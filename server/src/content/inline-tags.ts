/**
 * Styles of a text that Markdown has no mark for, stored as the tags every browser reads: colours (see colors.ts) and
 * underline.
 *
 *   Due <span style="color: red"><u>tomorrow</u></span>
 *
 * BlockNote reads this form but writes text without it, so the editor and the server's normalizer serialize through
 * withInlineTags. Pure: the browser bundle uses it as well.
 */
import { COLOR_END, type Colors, colorRuns, colorTag, cssColors, hasColor, plainColors } from "./colors.js";
import { storedTags } from "./literal-tags.js";
import { escapedText, type TextPlace } from "./text-escapes.js";
import { type InlineNode, inlineNodes, LINE_BREAK, mapInline, type MarkdownBlock, runsOf } from "./model.js";

export const UNDERLINE = "<u>";
export const UNDERLINE_END = "</u>";

/** Text without the tags of its styles, for code that reads the text of a page and does not show it. */
export function plainTags(markdown: string): string {
    return plainColors(markdown).replace(/<\/?u>/g, "");
}

/**
 * A serializer that keeps colours and underline: their tags go around the text as text of their own, which `serialize`
 * writes as it is. The text itself is escaped first (text-escapes.ts).
 */
export function withInlineTags<T extends MarkdownBlock>(serialize: (blocks: T[]) => string): (blocks: T[]) => string {
    const tagged = (block: T): T => {
        const own = mapInline(block, (content, cell) => tagContent(content, { startsLine: cell === undefined && block.type !== "heading", quote: block.type === "quote" }));
        return block.children?.length ? { ...own, children: (block.children as T[]).map(tagged) } : own;
    };
    return (blocks) => serialize(blocks.map(tagged));
}

function tagContent(content: unknown, place: TextPlace): unknown {
    const nodes = escapedText(withoutLeadingSpace(spacesApart(storedTags(inlineNodes(content)))), place);
    const runs = colorRuns(nodes).map(({ colors, nodes: colored }) => ({ colors, parts: runsOf(colored, isUnderlined, Object.is) }));
    if (!runs.some(({ colors, parts }) => hasColor(colors) || parts.some((part) => part.value))) return nodes;
    return runs.flatMap(({ colors, parts }) => {
        const inner = parts.flatMap((part) => (part.value ? [tag(UNDERLINE), ...part.nodes, tag(UNDERLINE_END)] : part.nodes));
        return hasColor(colors) ? [tag(colorTag(colors)), ...inner, tag(COLOR_END)] : inner;
    });
}

const tag = (text: string): InlineNode => ({ type: "text", text, styles: {} });

/** The editor lets no other style on inline code, and a tag does not reach over a line break. */
const isUnderlined = ({ text, styles }: InlineNode): boolean => styles?.underline === true && !styles.code && text !== LINE_BREAK;

const EMPHASIS = ["bold", "italic", "strike"];

/**
 * Emphasised text with the spaces at its edges as plain text: Markdown reads no marker that has a space on its inner side.
 * Such spaces come from a selection that took one along, or from a word in the middle given a style of its own.
 */
function spacesApart(nodes: readonly InlineNode[]): InlineNode[] {
    return nodes.flatMap((node) => {
        if (typeof node.text !== "string") return [{ ...node, content: spacesApart(inlineNodes(node.content)) }];
        if (node.styles?.code || !EMPHASIS.some((style) => node.styles?.[style])) return [node];
        const plain = Object.fromEntries(Object.entries(node.styles ?? {}).filter(([style]) => !EMPHASIS.includes(style)));
        const rest = node.text.trimStart();
        const text = rest.trimEnd();
        const before = node.text.slice(0, node.text.length - rest.length);
        return [{ ...node, text: before, styles: plain }, { ...node, text }, { ...node, text: rest.slice(text.length), styles: plain }].filter((part) => part.text !== "");
    });
}

/** Spaces at the start of a block mean nothing, and four of them would make it code. */
function withoutLeadingSpace(nodes: InlineNode[]): InlineNode[] {
    const [first, ...rest] = nodes;
    if (typeof first?.text !== "string" || !/^[ \t]/.test(first.text)) return nodes;
    const text = first.text.replace(/^[ \t]+/, "");
    return text ? [{ ...first, text }, ...rest] : withoutLeadingSpace(rest);
}

type LexerToken = { type: string; raw: string };

/** Text between two tags of a style. Types, not interfaces, so a lexer's open token type accepts them. */
export type ColoredToken = LexerToken & { type: "colored"; colors: Colors; tokens: LexerToken[] };
export type UnderlinedToken = LexerToken & { type: "underlined"; tokens: LexerToken[] };
type StyledToken = ColoredToken | UnderlinedToken;

const OPEN = /^<(span|u)(?:\s[^>]*)?>$/i;
const CLOSE = /^<\/(span|u)\s*>$/i;
const STYLE_ATTRIBUTE = /\sstyle="([^"]*)"/i;
const TYPE_OF: Readonly<Record<string, StyledToken["type"]>> = { span: "colored", u: "underlined" };

function openToken(tag: string): StyledToken | undefined {
    const name = OPEN.exec(tag)?.[1].toLowerCase();
    if (!name) return undefined;
    if (name === "u") return { type: "underlined", raw: "", tokens: [] };
    return { type: "colored", raw: "", colors: cssColors(STYLE_ATTRIBUTE.exec(tag)?.[1]), tokens: [] };
}

/** Tokens of a Markdown lexer with each coloured or underlined run as one token: a lexer reports the two tags on their own. */
export function groupTagged<T extends LexerToken>(tokens: readonly T[]): (T | StyledToken)[] {
    const out: (T | StyledToken)[] = [];
    const open: StyledToken[] = [];
    const add = (token: T | StyledToken): void => void (open.at(-1)?.tokens ?? out).push(token);
    for (const token of tokens) {
        const tag = token.type === "html" ? token.raw.trim() : "";
        const opened = openToken(tag);
        const closed = TYPE_OF[CLOSE.exec(tag)?.[1].toLowerCase() ?? ""];
        if (opened) open.push(opened);
        else if (closed && open.at(-1)?.type === closed) add(open.pop()!);
        else add(token);
    }
    while (open.length > 0) add(open.pop()!);
    return out;
}
