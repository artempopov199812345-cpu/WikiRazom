/**
 * Coloured text. Markdown has none, so a run of text with a colour is stored inside the tag every browser reads:
 *
 *   Due <span style="color: red">**tomorrow**</span>, <span style="background-color: yellow">not today</span>
 *
 * A colour is a name of the editor's palette, which has a shade of its own for the light and the dark theme. Any other
 * colour becomes the nearest name, and one that is nearly black, white or grey becomes ordinary text.
 *
 * BlockNote reads this form but writes text without it, so the editor and the server's normalizer serialize through
 * withColorTags. Pure: the browser bundle uses it as well.
 */
import { type InlineNode, inlineNodes, mapInline, type MarkdownBlock, LINE_BREAK, plainText, splitLines } from "./model.js";

/** The editor's palette, in the order it is offered. */
export const PALETTE = ["gray", "brown", "red", "orange", "yellow", "green", "blue", "purple", "pink"] as const;
export type PaletteColor = (typeof PALETTE)[number];

export interface Colors {
    text?: PaletteColor;
    background?: PaletteColor;
}

/** Common CSS names outside the palette. Black, white and unknown names are ordinary text. */
const CSS_NAMES: Readonly<Record<string, PaletteColor>> = {
    grey: "gray", silver: "gray", lightgray: "gray", lightgrey: "gray", darkgray: "gray", darkgrey: "gray",
    maroon: "brown", crimson: "red", darkred: "red", tomato: "red", darkorange: "orange", gold: "yellow", olive: "yellow",
    lime: "green", darkgreen: "green", lightgreen: "green", teal: "green", navy: "blue", darkblue: "blue", lightblue: "blue",
    aqua: "blue", cyan: "blue", indigo: "purple", violet: "purple", fuchsia: "pink", magenta: "pink",
};

/** Upper bounds of the hues, in degrees; what is past the last one is red again. */
const HUES: readonly (readonly [number, PaletteColor])[] = [
    [15, "red"], [45, "orange"], [70, "yellow"], [170, "green"], [245, "blue"], [300, "purple"], [340, "pink"],
];

const HEX = /^#([0-9a-f]{3}|[0-9a-f]{6})$/;
const RGB = /^rgba?\(\s*(\d{1,3})[\s,]+(\d{1,3})[\s,]+(\d{1,3})(?:[\s,/]+([\d.]+)%?)?\s*\)$/;

type Channels = readonly [number, number, number];

/** Channels of a hex or rgb() colour; undefined for anything else and for a fully transparent one. */
function channels(value: string): Channels | undefined {
    const hex = HEX.exec(value)?.[1];
    if (hex) {
        const size = hex.length / 3;
        const at = (index: number): number => Number.parseInt(hex.slice(index * size, (index + 1) * size).padStart(2, hex[index * size]), 16);
        return [at(0), at(1), at(2)];
    }
    const rgb = RGB.exec(value);
    return rgb && Number(rgb[4] ?? 1) !== 0 ? [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])] : undefined;
}

function byHue([r, g, b]: Channels): PaletteColor {
    const max = Math.max(r, g, b);
    const range = max - Math.min(r, g, b);
    const sector = max === r ? ((g - b) / range + 6) % 6 : max === g ? (b - r) / range + 2 : (r - g) / range + 4;
    const hue = sector * 60;
    // Brown is a dark orange.
    if (hue >= 10 && hue < 45 && max <= 153) return "brown";
    return HUES.find(([end]) => hue < end)?.[1] ?? "red";
}

function paletteColor(value: unknown, fromChannels: (rgb: Channels) => PaletteColor | undefined): PaletteColor | undefined {
    if (typeof value !== "string") return undefined;
    const name = value.trim().toLowerCase();
    const known = PALETTE.find((color) => color === name) ?? (Object.hasOwn(CSS_NAMES, name) ? CSS_NAMES[name] : undefined);
    if (known) return known;
    const rgb = channels(name);
    return rgb && fromChannels(rgb);
}

/** The palette's name for the colour of a text, or undefined for ordinary text: near black, or with little colour in it. */
export function textColor(value: unknown): PaletteColor | undefined {
    return paletteColor(value, (rgb) => {
        const max = Math.max(...rgb);
        return max < 92 || (max - Math.min(...rgb)) / max < 0.25 ? undefined : byHue(rgb);
    });
}

/** The palette's name for a background, or undefined for none. A pale tint counts: that is what a highlight is. */
export function backgroundColor(value: unknown): PaletteColor | undefined {
    return paletteColor(value, (rgb) => {
        const max = Math.max(...rgb);
        if (max - Math.min(...rgb) >= 10) return byHue(rgb);
        return max > 244 ? undefined : "gray";
    });
}

/** Colours of a CSS declaration list, such as a style attribute. */
export function cssColors(style: string | undefined): Colors {
    const value = (property: string): string | undefined =>
        new RegExp(`(?:^|;)\\s*${property}\\s*:\\s*([^;]+)`, "i").exec(style ?? "")?.[1].replace(/!important/i, "");
    return colorsOf(value("color"), value("background-color") ?? value("background"));
}

function colorsOf(text: unknown, background: unknown): Colors {
    const colors: Colors = { text: textColor(text), background: backgroundColor(background) };
    if (!colors.text) delete colors.text;
    if (!colors.background) delete colors.background;
    return colors;
}

export const hasColor = (colors: Colors): boolean => Boolean(colors.text || colors.background);

export const COLOR_END = "</span>";

export function colorTag({ text, background }: Colors): string {
    const style = [text && `color: ${text}`, background && `background-color: ${background}`].filter(Boolean).join("; ");
    return `<span style="${style}">`;
}

/** Text without its colour tags, for code that reads the text of a page and does not show it. */
export function plainColors(markdown: string): string {
    return markdown.replace(/<span style="[^"<>]*">|<\/span>/g, "");
}

type LexerToken = { type: string; raw: string };

/** Text between two colour tags. A type, not an interface, so a lexer's open token type accepts it. */
export type ColoredToken = LexerToken & { type: "colored"; colors: Colors; tokens: LexerToken[] };

const SPAN_OPEN = /^<span(?:\s[^>]*)?>$/i;
const SPAN_CLOSE = /^<\/span\s*>$/i;
const STYLE_ATTRIBUTE = /\sstyle="([^"]*)"/i;

/** Tokens of a Markdown lexer with each coloured run as one token: a lexer reports the two tags on their own. */
export function groupColored<T extends LexerToken>(tokens: readonly T[]): (T | ColoredToken)[] {
    const out: (T | ColoredToken)[] = [];
    const open: ColoredToken[] = [];
    const add = (token: T | ColoredToken): void => void (open.at(-1)?.tokens ?? out).push(token);
    for (const token of tokens) {
        const tag = token.type === "html" ? token.raw.trim() : "";
        if (SPAN_OPEN.test(tag)) open.push({ type: "colored", raw: "", colors: cssColors(STYLE_ATTRIBUTE.exec(tag)?.[1]), tokens: [] });
        else if (SPAN_CLOSE.test(tag) && open.length > 0) add(open.pop()!);
        else add(token);
    }
    while (open.length > 0) add(open.pop()!);
    return out;
}

/**
 * The document with the colours of whole blocks moved to their text, where the stored form has a place for them. As in the
 * editor, a block's colour covers the blocks nested in it.
 */
export function spreadBlockColors<T extends MarkdownBlock>(blocks: readonly T[], outer: Colors = {}): T[] {
    return blocks.map((block) => {
        const colors = { ...outer, ...colorsOf(block.props?.textColor, block.props?.backgroundColor) };
        // The fill of a cell stays on the cell; its text colour goes to the text.
        const painted = mapInline(block, (content, cell) => paint(content, { ...colors, ...colorsOf(cell?.props.textColor, undefined) }));
        return block.children?.length ? { ...painted, children: spreadBlockColors(block.children, colors) } : painted;
    });
}

function paint(content: unknown, colors: Colors): unknown {
    if (!hasColor(colors)) return content;
    const styles = { ...(colors.text ? { textColor: colors.text } : {}), ...(colors.background ? { backgroundColor: colors.background } : {}) };
    return inlineNodes(content).map((node) => (node.type === "link" ? { ...node, content: paint(node.content, colors) } : { ...node, styles: { ...styles, ...node.styles } }));
}

const sameColors = (a: Colors, b: Colors): boolean => a.text === b.text && a.background === b.background;

const isBlank = (nodes: readonly InlineNode[]): boolean => /^[^\S\n]*$/.test(plainText(nodes));

function joinOverSpaces(runs: readonly ColorRun[]): ColorRun[] {
    const joined: ColorRun[] = [];
    for (const run of runs) {
        const [before, gap] = joined.slice(-2);
        if (gap && isBlank(gap.nodes) && sameColors(before.colors, run.colors) && gap.colors.background === run.colors.background) {
            joined.pop();
            before.nodes.push(...gap.nodes, ...run.nodes);
        } else joined.push(run);
    }
    return joined;
}

export interface ColorRun {
    colors: Colors;
    nodes: InlineNode[];
}

/**
 * Inline content as runs of one colour, none longer than a line. A link with more than one colour becomes a link for each.
 * Inline code has none: the editor lets no other style on it. Spaces between two runs of one colour belong to it, and
 * other spaces alone have no text colour.
 */
export function colorRuns(content: unknown): ColorRun[] {
    const runs: ColorRun[] = [];
    const add = (node: InlineNode, colors: Colors): void => {
        const last = runs.at(-1);
        if (last && sameColors(last.colors, colors)) last.nodes.push(node);
        else runs.push({ colors, nodes: [node] });
    };
    for (const node of splitLines(content)) {
        if (node.type === "link") {
            for (const part of colorRuns(node.content)) add({ ...node, content: part.nodes }, part.colors);
            continue;
        }
        const { textColor, backgroundColor: fill, code } = node.styles ?? {};
        add(node, code || node.text === LINE_BREAK ? {} : colorsOf(isBlank([node]) ? undefined : textColor, fill));
    }
    return joinOverSpaces(runs);
}

/**
 * A serializer that keeps colours: the tags go around each coloured run as text of their own, which `serialize` writes as
 * it is. Text without colours passes through unchanged.
 */
export function withColorTags<T extends MarkdownBlock>(serialize: (blocks: T[]) => string): (blocks: T[]) => string {
    const tagged = (block: T): T => {
        const own = mapInline(block, tagContent);
        return block.children?.length ? { ...own, children: (block.children as T[]).map(tagged) } : own;
    };
    return (blocks) => serialize(blocks.map(tagged));
}

const EMPHASIS = ["bold", "italic", "strike"];

/**
 * Emphasised text with the spaces at its edges as plain text: Markdown reads no marker that has a space on its inner side,
 * and a word coloured in the middle of bold text leaves such spaces on both sides of it.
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

function tagContent(content: unknown): unknown {
    const runs = colorRuns(spacesApart(inlineNodes(content)));
    if (!runs.some((run) => hasColor(run.colors))) return content;
    const tag = (text: string): InlineNode => ({ type: "text", text, styles: {} });
    return runs.flatMap(({ colors, nodes }) => (hasColor(colors) ? [tag(colorTag(colors)), ...nodes, tag(COLOR_END)] : nodes));
}
