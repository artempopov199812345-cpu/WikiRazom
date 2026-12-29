/**
 * README «Обмеження (чесно)»: the attachments bullet must describe the feature as the code ships it. The numbers it names
 * (the upload limit, its env variable, the default allowed types, the switch) are read from the settings registry, so a
 * changed default fails here until the README follows.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { UNUSED_FILE_DAYS } from "../src/storage.js";
import { FIELDS } from "../src/settings/registry.js";

const README = readFileSync(new URL("../../README.uk.md", import.meta.url), "utf8");

/** Text of the «Обмеження (чесно)» section: from its heading up to the next level-2 heading (or the end). */
function limitationsSection(): string {
    const head = /^## Обмеження \(чесно\)\s*$/m.exec(README);
    if (!head) throw new Error("README has no section «Обмеження (чесно)»");
    const rest = README.slice(head.index + head[0].length);
    const next = /^## /m.exec(rest);
    return next ? rest.slice(0, next.index) : rest;
}

/** The attachments bullet of that section, from its "- Вкладення" line up to the next bullet, whitespace collapsed. */
function attachmentsBullet(): string {
    const section = limitationsSection();
    const start = section.search(/^- Вкладення/m);
    if (start < 0) throw new Error("README «Обмеження» has no attachments bullet");
    const rest = section.slice(start + 1);
    const next = /^- /m.exec(rest);
    return section.slice(start, next ? start + 1 + next.index : undefined).replace(/\s+/g, " ");
}

interface SettingFacts {
    default?: unknown;
    env?: string;
    min?: number;
    max?: number;
}

function setting(key: string): SettingFacts {
    const field = FIELDS.find((f) => f.key === key);
    if (!field) throw new Error(`no setting ${key} in the registry`);
    return field as unknown as SettingFacts;
}

/** Short label the README uses for each allowed upload type (the defaults of content.allowedUploadTypes). */
const README_LABEL_BY_MIME: Record<string, string> = {
    "image/png": "PNG",
    "image/jpeg": "JPEG",
    "image/gif": "GIF",
    "image/webp": "WebP",
    "application/pdf": "PDF",
    "text/plain": "TXT",
    "text/csv": "CSV",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "DOCX",
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "XLSX",
    "application/vnd.openxmlformats-officedocument.presentationml.presentation": "PPTX",
    "application/zip": "ZIP",
};

describe("README attachments bullet matches the shipped feature", () => {
    it("no longer says that uploads are missing", () => {
        expect(limitationsSection()).not.toMatch(/Немає зображень і вкладень/);
        expect(attachmentsBullet()).not.toMatch(/не реалізовано/);
    });

    it("says the feature is on by default, under the content.attachmentsEnabled switch", () => {
        expect(setting("content.attachmentsEnabled").default).toBe(true);
        expect(attachmentsBullet()).toContain("`content.attachmentsEnabled`");
    });

    it("names the upload limit, its env variable, its default and its range from the registry", () => {
        const limit = setting("content.maxUploadMb");
        const bullet = attachmentsBullet();
        expect(limit.default).toBe(20);
        expect(limit.env).toBe("MAX_UPLOAD_MB");
        expect(bullet).toContain("`content.maxUploadMb`");
        expect(bullet).toContain("`MAX_UPLOAD_MB`");
        expect(bullet).toContain(`${limit.default} МБ`);
        expect(bullet).toContain(`від ${limit.min} до ${limit.max} МБ`);
    });

    it("lists the default allowed types exactly as the settings define them", () => {
        const defaults = setting("content.allowedUploadTypes").default as string[];
        expect(Object.keys(README_LABEL_BY_MIME).sort()).toEqual([...defaults].sort());
        const listed = /Типи за замовчуванням: ([^;]+);/.exec(attachmentsBullet())?.[1].split(",").map((s) => s.trim()) ?? [];
        expect(listed.slice().sort()).toEqual(defaults.map((mime) => README_LABEL_BY_MIME[mime]).sort());
    });

    it("says the bytes are on disk, apart from the database, and where that is explained", () => {
        const bullet = attachmentsBullet();
        expect(bullet).toMatch(/вміст на диску/);
        expect(bullet).toContain("docs/file-storage.md");
    });

    it("says each upload is read into memory whole, and how long a deleted file's bytes stay", () => {
        const bullet = attachmentsBullet();
        expect(bullet).toMatch(/читається в пам'ять цілком/);
        expect(bullet).toContain(`через ${UNUSED_FILE_DAYS} днів`);
        expect(bullet).toContain("`data.trashRetentionDays`");
    });
});
