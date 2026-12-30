/**
 * Fence-aware scan of stored Markdown: headings, section ranges and section ids. Pure (no I/O).
 *
 * Section ids are positional, not stable: a heading with the same slug added or removed above a section renumbers the
 * ids below it, so an id names a different section once the outline changes. An id is valid only for the outline it
 * was read from. A heading text reference works only while that text is unique on the page; a duplicate text is refused.
 *
 * A heading is an ATX line ("## Title") outside fenced code. Lines inside ``` or ~~~ fences are never headings, so a
 * shell comment such as "# install" in a code block does not split the page. The fence rule matches markdown.ts. Nor is
 * a heading in the body of a collapsible block (<details>): a section holds such a block whole.
 */
import { badRequest, notFound } from "../types.js";
import { detailsDepthChange } from "./collapsible.js";
import { plainTags } from "./inline-tags.js";
import { unescapedText } from "./text-escapes.js";

export const FENCE_LINE = /^\s*(```|~~~)/;
const FENCE_OPEN = /^\s*(`{3,}|~{3,})/;
const FENCE_CLOSE = /^\s*(`{3,}|~{3,})[ \t\r]*$/;

/** Role of a line in fenced code: the opening or closing fence line, a line inside, or text outside. */
export type FenceRole = "open" | "close" | "code" | "text";

/**
 * Follows fenced code line by line as CommonMark does: a fence closes only on a bare run of its own character at least
 * as long as the opener, so a ```` block may hold ``` lines.
 */
export class FenceTracker {
    private opener: string | null = null;

    get inside(): boolean {
        return this.opener !== null;
    }

    step(line: string): FenceRole {
        if (this.opener === null) {
            const open = FENCE_OPEN.exec(line);
            if (!open) return "text";
            this.opener = open[1];
            return "open";
        }
        const close = FENCE_CLOSE.exec(line);
        if (!close || close[1][0] !== this.opener[0] || close[1].length < this.opener.length) return "code";
        this.opener = null;
        return "close";
    }
}
const ATX_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;

export interface Heading {
    /**
     * Section id: slug of the heading text plus its occurrence number among equal slugs, e.g. "вступ-0". The number is
     * positional and shifts when a same-slug heading is added or removed above (see the file header).
     */
    id: string;
    text: string;
    level: number;
    /** 0-based index of the heading line. */
    line: number;
    /** First body line (line + 1). */
    bodyStart: number;
    /** Exclusive end of the direct body: the next heading of any level, or the end of the page. */
    bodyEnd: number;
    /** Exclusive end of the whole subtree: the next heading of the same or a higher level, or the end of the page. */
    subtreeEnd: number;
}

export interface ScannedDocument {
    lines: string[];
    headings: Heading[];
}

export function splitLines(md: string): string[] {
    return md.replace(/\r\n?/g, "\n").split("\n");
}

/** Lower-cased, Unicode-aware slug: letters and digits kept, every other run becomes one dash. */
export function slugify(text: string): string {
    const slug = text.normalize("NFC").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "");
    return slug || "section";
}

export function scanDocument(md: string): ScannedDocument {
    const lines = splitLines(md);
    const raw: { text: string; level: number; line: number }[] = [];
    const fences = new FenceTracker();
    let depth = 0;
    lines.forEach((line, index) => {
        if (fences.step(line) !== "text") return;
        // A heading in the body of a collapsible block belongs to that block, not to the page's outline.
        const inside = depth > 0;
        depth = Math.max(0, depth + detailsDepthChange(line));
        if (inside) return;
        const m = ATX_HEADING.exec(line);
        if (!m) return;
        const text = unescapedText(plainTags(m[2] ?? "").replace(/(?:^|[ \t]+)#+$/, "").trim());
        raw.push({ text, level: m[1].length, line: index });
    });

    const occurrences = new Map<string, number>();
    const headings: Heading[] = raw.map((h, index) => {
        const slug = slugify(h.text);
        const k = occurrences.get(slug) ?? 0;
        occurrences.set(slug, k + 1);
        const next = raw[index + 1];
        const bodyEnd = next ? next.line : lines.length;
        let subtreeEnd = lines.length;
        for (let j = index + 1; j < raw.length; j++) {
            if (raw[j].level <= h.level) {
                subtreeEnd = raw[j].line;
                break;
            }
        }
        return { id: `${slug}-${k}`, text: h.text, level: h.level, line: h.line, bodyStart: h.line + 1, bodyEnd, subtreeEnd };
    });
    return { lines, headings };
}

/** Finds a section by its id, or by its exact heading text (case-insensitive). Ambiguous text asks for the id. */
export function findHeading(headings: readonly Heading[], ref: string): Heading {
    const trimmed = ref.trim();
    const byId = headings.find((h) => h.id === trimmed);
    if (byId) return byId;
    const key = trimmed.toLowerCase();
    const matches = headings.filter((h) => h.text.toLowerCase() === key);
    if (matches.length === 1) return matches[0];
    if (matches.length > 1) {
        throw badRequest(`Заголовок «${trimmed}» повторюється; вкажіть id: ${matches.map((m) => m.id).join(", ")}`);
    }
    throw notFound(`Розділ «${trimmed}» не знайдено; перегляньте get_outline`);
}

/** True for a line that would open or close a code fence. */
export function isFenceLine(line: string): boolean {
    return FENCE_LINE.test(line);
}

/** True when the text has an ATX heading line outside fenced code. */
export function hasHeading(md: string): boolean {
    return scanDocument(md).headings.length > 0;
}

/** Removes leading and trailing blank lines only; indentation inside the text is kept. */
export function trimBlankLines(lines: readonly string[]): string[] {
    let start = 0;
    let end = lines.length;
    while (start < end && lines[start].trim() === "") start++;
    while (end > start && lines[end - 1].trim() === "") end--;
    return lines.slice(start, end);
}

/** The direct body of a heading (lines after it, up to the next heading of any level), without outer blank lines. */
export function bodyLines(scan: ScannedDocument, heading: Heading): string[] {
    return trimBlankLines(scan.lines.slice(heading.bodyStart, heading.bodyEnd));
}
