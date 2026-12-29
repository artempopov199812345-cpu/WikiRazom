/**
 * Attachment rules: MIME allowlist, magic-byte checks, file name sanitizing, response headers.
 * Rules without database access: the upload limit and allowed types come from the in-memory settings store
 * (settings/store.ts). services.ts applies checkUpload; routes/attachments.ts uses the header helpers when
 * streaming a file.
 */
import { createHash } from "node:crypto";
import { imageSize } from "image-size";
import { settingValue } from "./settings/store.js";
import { AppError, badRequest } from "./types.js";

const MAX_NAME_LENGTH = 200;

const DOCX = "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const XLSX = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
const PPTX = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

/** Upload limit in bytes: the content.maxUploadMb setting (database, then MAX_UPLOAD_MB, then 20 MB). */
export function maxUploadBytes(): number {
    return Math.floor(settingValue("content.maxUploadMb") * 1024 * 1024);
}

const hasBytes = (data: Buffer, at: number, bytes: number[]): boolean =>
    data.length >= at + bytes.length && bytes.every((b, i) => data[at + i] === b);

const hasAscii = (data: Buffer, at: number, text: string): boolean =>
    data.length >= at + text.length && data.toString("latin1", at, at + text.length) === text;

const isZip = (data: Buffer): boolean => hasBytes(data, 0, [0x50, 0x4b, 0x03, 0x04]);

/** Office Open XML files are zip archives; the part name tells Word, Excel and PowerPoint apart. */
const isOfficeZip = (marker: string) => (data: Buffer): boolean => isZip(data) && data.includes(marker);

/** Plain text has no signature: it must be valid UTF-8 without NUL bytes (binary data usually has them). */
function isUtf8Text(data: Buffer): boolean {
    if (data.includes(0)) return false;
    try {
        new TextDecoder("utf-8", { fatal: true }).decode(data);
        return true;
    } catch {
        return false;
    }
}

interface AllowedType {
    mime: string;
    ext: string;
    /** Shown inline by the browser (images only); everything else, PDF included, is a download: the sandbox CSP would break the PDF viewer. */
    inline: boolean;
    /** Magic-byte check: the content must really be of this type. */
    matches: (data: Buffer) => boolean;
}

const ALLOWED: AllowedType[] = [
    { mime: "image/png", ext: "png", inline: true, matches: (d) => hasBytes(d, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
    { mime: "image/jpeg", ext: "jpg", inline: true, matches: (d) => hasBytes(d, 0, [0xff, 0xd8, 0xff]) },
    { mime: "image/gif", ext: "gif", inline: true, matches: (d) => hasAscii(d, 0, "GIF87a") || hasAscii(d, 0, "GIF89a") },
    { mime: "image/webp", ext: "webp", inline: true, matches: (d) => hasAscii(d, 0, "RIFF") && hasAscii(d, 8, "WEBP") },
    { mime: "application/pdf", ext: "pdf", inline: false, matches: (d) => hasAscii(d, 0, "%PDF-") },
    { mime: "text/plain", ext: "txt", inline: false, matches: isUtf8Text },
    { mime: "text/csv", ext: "csv", inline: false, matches: isUtf8Text },
    { mime: DOCX, ext: "docx", inline: false, matches: isOfficeZip("word/document.xml") },
    { mime: XLSX, ext: "xlsx", inline: false, matches: isOfficeZip("xl/workbook.xml") },
    { mime: PPTX, ext: "pptx", inline: false, matches: isOfficeZip("ppt/presentation.xml") },
    { mime: "application/zip", ext: "zip", inline: false, matches: isZip },
];

export const ALLOWED_MIME_TYPES: readonly string[] = ALLOWED.map((t) => t.mime);

/** Size of an image in pixels, as shown (a photo may be stored turned), or undefined when its header does not tell. */
export function pixelSize(data: Uint8Array): { width: number; height: number } | undefined {
    try {
        const { width, height, orientation = 1 } = imageSize(data);
        return orientation >= 5 ? { width: height, height: width } : { width, height };
    } catch {
        return undefined;
    }
}

/** Browsers render these types themselves; they are the only ones sent with Content-Disposition inline. */
export const isInlineType = (mime: string): boolean => ALLOWED.find((t) => t.mime === mime)?.inline ?? false;

/** Text types are sent with an explicit charset, because their content was checked as UTF-8. */
export function responseContentType(mime: string): string {
    return mime.startsWith("text/") ? `${mime}; charset=utf-8` : mime;
}

export interface UploadInput {
    fileName: string;
    mimeType: string;
    data: Uint8Array;
}

export interface CheckedUpload {
    fileName: string;
    mimeType: string;
    data: Buffer;
}

// The workspace may allow fewer types than the rules know (content.allowedUploadTypes).
const permitted = (type: AllowedType): boolean => settingValue("content.allowedUploadTypes").includes(type.mime);

/**
 * Validates an upload: allowlisted type, size limit, and content that matches the declared type. An image whose bytes
 * are another allowed image type (a JPEG named .png) is taken as that type.
 */
export function checkUpload(input: UploadInput): CheckedUpload {
    const mime = String(input.mimeType ?? "").split(";")[0].trim().toLowerCase();
    if (mime === "image/svg+xml") throw badRequest("SVG-файли не можна завантажувати: вони можуть містити скрипти");
    const declared = ALLOWED.find((t) => t.mime === mime);
    if (!declared || !permitted(declared)) {
        throw badRequest(`Тип файлу не дозволено: ${mime || "невідомий"}`);
    }

    const data = Buffer.from(input.data.buffer, input.data.byteOffset, input.data.byteLength);
    if (data.length === 0) throw badRequest("Файл порожній");
    const limit = maxUploadBytes();
    if (data.length > limit) {
        throw new AppError(413, "too_large", `Файл завеликий: максимум ${formatSize(limit)}`);
    }
    const rule = declared.matches(data) ? declared : declared.inline ? ALLOWED.find((t) => t.inline && permitted(t) && t.matches(data)) : undefined;
    if (!rule) throw badRequest(`Вміст файлу не відповідає типу ${declared.mime}`);

    return { fileName: sanitizeFileName(input.fileName, rule.ext), mimeType: rule.mime, data };
}

/**
 * Keeps only a plain base name: no directories, no control characters, no characters that break
 * headers or file systems, no leading dots. Adds the extension of the detected type when missing.
 */
export function sanitizeFileName(raw: string, ext: string): string {
    const base = String(raw ?? "").split(/[\\/]/).pop() ?? "";
    let name = base
        .normalize("NFC")
        // Control characters, reserved punctuation, zero-width marks and bidi overrides (they can disguise a file's extension).
        .replace(/[\x00-\x1f\x7f"<>:|?*​-‏‪-‮⁦-⁩﻿]/g, "_")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/^\.+/, "")
        .trim();
    if (!name) name = `file.${ext}`;
    else if (!/\.[^.]+$/.test(name)) name = `${name}.${ext}`;
    if (name.length > MAX_NAME_LENGTH) {
        const dot = name.lastIndexOf(".");
        const tail = dot > 0 && name.length - dot <= 12 ? name.slice(dot) : "";
        name = name.slice(0, MAX_NAME_LENGTH - tail.length) + tail;
    }
    return name;
}

/** Content-Disposition with an ASCII fallback and an RFC 5987 UTF-8 filename. */
export function contentDisposition(fileName: string, inline: boolean): string {
    const fallback = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
    const encoded = encodeURIComponent(fileName).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
    return `${inline ? "inline" : "attachment"}; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

/** Content-Security-Policy for non-image files: no scripts, no embedded frames, sandboxed. */
export const NON_IMAGE_CSP = "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox";

export const sha256Hex = (data: Uint8Array): string => createHash("sha256").update(data).digest("hex");

/** Human-readable size in Ukrainian units, for messages and MCP output. */
export function formatSize(bytes: number): string {
    if (bytes < 1024) return `${bytes} Б`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} КБ`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} МБ`;
}
