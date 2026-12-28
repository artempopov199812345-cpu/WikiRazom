/**
 * Collapsible blocks: a one-line title the reader opens to see a body of any blocks. Stored in the GitHub form:
 *
 *   <details>
 *   <summary>Title as inline HTML</summary>
 *
 *   Body in Markdown
 *
 *   </details>
 *
 * The editor holds one as BlockNote's toggleListItem. BlockNote reads this form, but writes a toggle as a bullet, so the
 * documents of the editor and the server's normalizer go through writeMarkdown: it writes the toggles and hands every
 * other block to BlockNote. Pure: the browser bundle uses it as well.
 */
import { escapeText, oneLine } from "./html.js";
import { inlineHtml } from "./inline-html.js";
import type { MarkdownBlock } from "./model.js";

/** The editor's block type for a collapsible block. */
export const COLLAPSIBLE_TYPE = "toggleListItem";

/**
 * Markdown of a document: collapsible blocks in the form above, runs of other blocks through `serialize`. A document
 * without collapsible blocks is serialized in one call, so its text is exactly what `serialize` gives.
 */
export function writeMarkdown<T extends MarkdownBlock>(blocks: readonly T[], serialize: (blocks: T[]) => string): string {
    if (!blocks.some(isCollapsible)) return serialize([...blocks]);
    const parts: string[] = [];
    let run: T[] = [];
    const flush = (): void => {
        if (run.length > 0) parts.push(serialize(run).replace(/^\n+|\s+$/g, ""));
        run = [];
    };
    for (const block of blocks) {
        if (!isCollapsible(block)) {
            run.push(block);
            continue;
        }
        flush();
        parts.push(detailsBlock(inlineHtml(block.content), writeMarkdown((block.children ?? []) as T[], serialize).trim()));
    }
    flush();
    return `${parts.filter(Boolean).join("\n\n")}\n`;
}

function isCollapsible(block: MarkdownBlock): boolean {
    return block.type === COLLAPSIBLE_TYPE;
}

/** A collapsible block from a plain-text title and a Markdown body, for agents and imports. */
export function collapsibleBlock(title: string, body: string): string {
    return detailsBlock(escapeText(oneLine(title).trim()), body.replace(/\r\n?/g, "\n").trim());
}

function detailsBlock(summary: string, body: string): string {
    return ["<details>", `<summary>${summary}</summary>`, ...(body ? ["", body] : []), "", "</details>"].join("\n");
}

const DETAILS_OPEN = /<details(?=[\s>])[^>]*>/i;
const DETAILS_CLOSE = /<\/details\s*>/i;

/** How a line outside fenced code changes the collapsible-block depth: opening tags minus closing tags. */
export function detailsDepthChange(line: string): number {
    if (!line.includes("details")) return 0;
    return line.split(DETAILS_OPEN).length - line.split(DETAILS_CLOSE).length;
}

/** True when a line holds an opening <details> tag. */
export function opensDetails(line: string): boolean {
    return DETAILS_OPEN.test(line);
}
