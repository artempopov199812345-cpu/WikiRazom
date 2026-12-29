/**
 * A tag of ours written about rather than used: "the <u> tag". The editor's parser takes every one for a tag, and an opening
 * one alone would style the rest of the page. In the stored text such a tag is "&lt;u>", in the editor "<u>".
 * Pure: the browser bundle uses it as well.
 */
import { FenceTracker } from "./markdown-scan.js";
import { type InlineNode, inlineNodes, mapInline, type MarkdownBlock } from "./model.js";

/** Code, which holds no tags, or a tag, with the backslash that makes it text. */
const CODE_OR_TAG = /(?<!`)(`+)(?!`).*?(?<!`)\1(?!`)|(\\?)<(\/?)(u|span)\b[^>\n]{0,300}>/gi;
const ANY_TAG = /(?:<|&lt;)\/?(?:u|span)\b/i;
const LITERAL = /<(?=\/?(?:u|span)\b)/gi;
const STORED = /&lt;(?=\/?(?:u|span)\b)/gi;

/** The text with every tag that has no counterpart, or is escaped with a backslash, as text. */
function unpairedAsText(markdown: string): string {
    if (!ANY_TAG.test(markdown)) return markdown;
    const lines = markdown.split("\n");
    const fences = new FenceTracker();
    const text = new Set<string>();
    const open: Record<string, string[]> = { u: [], span: [] };
    const scan = lines.map((line) => fences.step(line) === "text");
    const eachTag = (visit: (key: string, match: string, escaped: string, close: string, name: string) => string): string[] =>
        lines.map((line, index) =>
            scan[index] ? line.replace(CODE_OR_TAG, (match, ticks: string | undefined, escaped: string, close: string, name: string, at: number) => (ticks ? match : visit(`${index}:${at}`, match, escaped, close, name.toLowerCase()))) : line,
        );
    eachTag((key, match, escaped, close, name) => {
        if (escaped) text.add(key);
        else if (!close) open[name].push(key);
        else if (open[name].pop() === undefined) text.add(key);
        return match;
    });
    for (const key of [...open.u, ...open.span]) text.add(key);
    return eachTag((key, match, escaped) => (text.has(key) ? `&lt;${match.slice(escaped.length + 1)}` : match)).join("\n");
}

const replaceText = (nodes: readonly InlineNode[], from: RegExp, to: string): InlineNode[] =>
    nodes.map((node) => {
        if (typeof node.text !== "string") return { ...node, content: replaceText(inlineNodes(node.content), from, to) };
        return node.styles?.code ? node : { ...node, text: node.text.replace(from, to) };
    });

/** Text of the editor as it is stored. */
export const storedTags = (nodes: readonly InlineNode[]): InlineNode[] => replaceText(nodes, LITERAL, "&lt;");

/** The blocks of a stored text: `parse` reads what Markdown has a form for. */
export function readDocument<T extends MarkdownBlock>(markdown: string, parse: (markdown: string) => T[]): T[] {
    const shown = (block: T): T => {
        const own = mapInline(block, (content) => replaceText(inlineNodes(content), STORED, "<"));
        return block.children?.length ? { ...own, children: (block.children as T[]).map(shown) } : own;
    };
    const blocks = parse(unpairedAsText(markdown));
    return ANY_TAG.test(markdown) ? blocks.map(shown) : blocks;
}
