/**
 * Response compression and ETags for the HTTP layer, without a dependency: node:zlib transforms and node:crypto.
 *
 * Brotli (quality 3) is preferred, gzip (level 2) is the fallback, both chosen by Accept-Encoding. Responses under 1 KB,
 * already encoded ones, partial (Range) ones, SSE streams and binary types are sent as they are.
 */
import { createHash } from "node:crypto";
import { pipeline, type Readable } from "node:stream";
import { constants, createBrotliCompress, createGzip, type BrotliCompress, type Gzip } from "node:zlib";

export const COMPRESS_MIN_BYTES = 1024;
/** Above this size the body is not hashed for an ETag (hashing is synchronous on the event loop). */
export const ETAG_MAX_BYTES = 8 * 1024 * 1024;

const COMPRESSIBLE = /^(text\/(?!event-stream)|application\/(json|javascript|xml|x-ndjson|manifest\+json|ld\+json)\b|image\/svg\+xml|application\/[\w.+-]+\+(json|xml)\b)/i;

export function isCompressibleType(contentType: unknown): boolean {
    return typeof contentType === "string" && COMPRESSIBLE.test(contentType.trim());
}

export type Encoding = "br" | "gzip";

/** Picks brotli, then gzip, from an Accept-Encoding header. q=0 refuses an encoding; "*" covers the ones not listed. */
export function negotiateEncoding(header: string | undefined): Encoding | null {
    if (!header) return null;
    const weights = new Map<string, number>();
    for (const part of header.split(",")) {
        const [rawName, ...params] = part.trim().toLowerCase().split(";");
        const name = rawName.trim();
        if (!name) continue;
        let quality = 1;
        for (const param of params) {
            const match = /^\s*q\s*=\s*([\d.]+)\s*$/.exec(param);
            if (match) quality = Number(match[1]);
        }
        weights.set(name, quality);
    }
    const weightOf = (encoding: string): number => weights.get(encoding) ?? weights.get("*") ?? 0;
    if (weightOf("br") > 0) return "br";
    if (weightOf("gzip") > 0) return "gzip";
    return null;
}

export function createEncoder(encoding: Encoding): BrotliCompress | Gzip {
    if (encoding === "br") {
        return createBrotliCompress({ params: { [constants.BROTLI_PARAM_QUALITY]: 3 } });
    }
    return createGzip({ level: 2 });
}

/** Weak validator over the identity body. Short, stable and cheap enough for bodies up to ETAG_MAX_BYTES. */
export function weakEtag(body: string | Buffer): string {
    return `W/"${createHash("sha1").update(body).digest("hex").slice(0, 24)}"`;
}

/** True when an If-None-Match header names the tag (weak comparison: the W/ prefix is ignored, "*" matches anything). */
export function ifNoneMatchHits(header: string | undefined, etag: string): boolean {
    if (!header) return false;
    const strip = (tag: string): string => tag.trim().replace(/^W\//, "");
    const want = strip(etag);
    return header.split(",").some((candidate) => {
        const tag = candidate.trim();
        return tag === "*" || strip(tag) === want;
    });
}

/** Encodes an in-memory body through a zlib transform. The work runs on the libuv threadpool, not the event loop. */
export function encodeBody(body: string | Buffer, encoding: Encoding): Readable {
    // Тіло вже в пам’яті. Передаємо його компресору одним записом.
    const encoder = createEncoder(encoding);
    encoder.end(body);
    return encoder;
}

/** Wraps a stream payload (static files, attachments) in the same transform. Whichever of the two ends early closes the other. */
export function encodeStream(stream: Readable, encoding: Encoding): Readable {
    return pipeline(stream, createEncoder(encoding), () => undefined);
}
