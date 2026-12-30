import { readingEscapes } from "../../../../server/src/content/text-escapes.js";
import { documentStats } from "../../editor/textStats.js";

/**
 * Plain text of a Markdown page, for reading-time estimates. Fenced blocks (code, charts, kpi, diagrams) are skipped:
 * they are not read like prose. Link targets and image paths are dropped, link labels are kept.
 */
export function markdownToPlainText(markdown: string): string {
    return readingEscapes(markdown, (text) =>
        text
            .replace(/```[\s\S]*?```/g, " ")
            .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
            .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
            .replace(/<[^>]+>/g, " ")
            .replace(/^\s{0,3}(#{1,6}|>|[-*+]|\d+[.)])\s+/gm, "")
            .replace(/\[[ xX]\]\s+/g, "")
            .replace(/[*_~`|#]/g, " "),
    );
}

/** Whole minutes to read the page at 200 words per minute; 0 when the page has no text. */
export function readingMinutes(markdown: string): number {
    return documentStats([{ content: markdownToPlainText(markdown) }]).readingMinutes;
}

/** URL-safe anchor from a heading: "Вступ до API" becomes "вступ-до-api". Letters of any alphabet are kept. */
export function slugify(text: string): string {
    const slug = text
        .normalize("NFC")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\s-]/gu, "")
        .trim()
        .replace(/\s+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-+|-+$/g, "");
    return slug || "section";
}

/** One unique slug per heading, in document order. A repeated title gets "-2", "-3" and so on. */
export function uniqueSlugs(titles: string[]): string[] {
    const taken = new Set<string>();
    return titles.map((title) => {
        const base = slugify(title);
        let slug = base;
        for (let n = 2; taken.has(slug); n += 1) slug = `${base}-${n}`;
        taken.add(slug);
        return slug;
    });
}
