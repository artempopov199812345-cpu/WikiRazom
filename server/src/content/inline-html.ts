/** Inline content as HTML, for the places of the stored form where Markdown is not read: <summary> and table cells. */
import { COLOR_END, colorRuns, colorTag, hasColor } from "./colors.js";
import { escapeAttribute, escapeText, oneLine } from "./html.js";
import { type InlineNode, inlineNodes } from "./model.js";

/** From the innermost tag to the outermost. */
const STYLE_TAGS: readonly (readonly [string, string])[] = [
    ["code", "code"],
    ["strike", "s"],
    ["underline", "u"],
    ["italic", "em"],
    ["bold", "strong"],
];

/** `lines` says what becomes of the line breaks in a text; without it the text is one line. */
export function inlineHtml(content: unknown, lines: (html: string) => string = oneLine): string {
    const nodeHtml = (node: InlineNode): string => {
        if (node.type === "link" && typeof node.href === "string") return `<a href="${escapeAttribute(node.href)}">${nodesHtml(inlineNodes(node.content))}</a>`;
        if (typeof node.text !== "string") return "";
        return STYLE_TAGS.reduce((html, [style, tag]) => (node.styles?.[style] === true ? `<${tag}>${html}</${tag}>` : html), lines(escapeText(node.text)));
    };
    // Neighbours share a tag, as they do once the editor has read them; outer tags first, so the inner ones become neighbours.
    const nodesHtml = (nodes: InlineNode[]): string => STYLE_TAGS.reduceRight((html, [, tag]) => html.replaceAll(`</${tag}><${tag}>`, ""), nodes.map(nodeHtml).join(""));
    return colorRuns(content)
        .map(({ colors, nodes }) => (hasColor(colors) ? `${colorTag(colors)}${nodesHtml(nodes)}${COLOR_END}` : nodesHtml(nodes)))
        .join("");
}
