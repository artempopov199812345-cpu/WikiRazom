/**
 * Which rendered blocks the changed-block preview marks. A block is marked when its visible text is an added line of the
 * proposal, or begins with one. Both sides are compared normalized (case, spaces), so the match is on words, not on any
 * fragment of a longer block.
 */

import { plainTags } from "../../../../server/src/content/inline-tags.js";
import { readingEscapes } from "../../../../server/src/content/text-escapes.js";

/** Shorter fragments such as "і" or "так" would match too many blocks, so they are not used to mark. */
export const MIN_MATCH_LENGTH = 4;

/** Text a rendered block shows: Markdown markup is dropped, an escaped character is kept. */
export function plainText(line: string): string {
    return readingEscapes(line, (text) =>
        plainTags(text)
            .replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+[.)]\s+)/, "")
            .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
            .replace(/[*_`~|]+/g, " "),
    );
}

export function normalize(text: string): string {
    return text.replace(/\s+/g, " ").trim().toLowerCase();
}

/** The texts to look for: the visible text of each added line, normalized. Short ones are left out. */
export function addedNeedles(addedLines: readonly string[]): string[] {
    return addedLines.map((line) => normalize(plainText(line))).filter((text) => text.length >= MIN_MATCH_LENGTH);
}

/**
 * True when the block's visible text is one of the needles, or starts with one as whole words: "мова" marks "мова, яка"
 * but not "мовами". A line that is a fragment in the middle of a longer block is not a match.
 */
export function isChangedBlock(blockText: string, needles: readonly string[]): boolean {
    const text = normalize(blockText);
    return text !== "" && needles.some((needle) => startsWithWhole(text, needle));
}

function startsWithWhole(text: string, needle: string): boolean {
    if (!text.startsWith(needle)) return false;
    const next = text.charAt(needle.length);
    return next === "" || !/[\p{L}\p{N}]/u.test(next);
}
