/**
 * Running text that the editor's Markdown would read as marks: "600*18*12/365" is a formula, not emphasis, and "1. " at the
 * start of a paragraph is not a list. BlockNote writes text as it is, so the writers of this folder escape such characters
 * with a backslash, and code that reads the stored text for its words takes the escapes away.
 * Pure: the browser bundle uses it as well.
 */
import { type InlineNode, inlineNodes } from "./model.js";

/** What the editor's parser takes after a backslash as the character itself. */
const ESCAPABLE = "\\`*_{}[]()#+-.!~|>";
/** An escape, or code, where a backslash is itself: a fenced block, or a code span as literal-tags.ts reads one. */
const ESCAPE_OR_CODE = /^[ \t]*(`{3,}|~{3,})[^\n]*(?:\n[\s\S]*?(?:\n[ \t]*\1[`~]*[ \t]*(?=\n|$)|$(?![\s\S])))?|(?<!`)(`+)(?!`).*?(?<!`)\2(?!`)|\\([\\`*_{}[\]()#+\-.!~|>])|\u200b(?==+[ \t]*$)/gm;

/** Starts of a line the parser reads as a block: a heading, quote, list item, rule or table row. */
const LINE_MARKS = [/^#{1,6}(?:[ \t]|$)/, /^>/, /^[-+*](?:[ \t]|$)/, /^([-*_])[ \t]*(?:\1[ \t]*){2,}$/, /^\|.+\|[ \t]*$/];
/**
 * A line of "=" after another line of the block, which the parser takes for a heading's underline. "=" has no escape, so a
 * zero-width space goes before it.
 */
const UNDERLINE = /^=+[ \t]*$/;
const UNDERLINE_GUARD = "\u200b";
/** A number then "." or ")": the mark to escape is after the digits. */
const NUMBERED = /^\d+(?=[.)](?:[ \t]|$))/;
/** The marker that makes a quote a callout ("> [!NOTE]"): a mark the writer means. */
const CALLOUT_MARKER = /^\[![A-Za-z]+\]/;

/**
 * Neighbour of a character: itself, "" at the edge of the block, or undefined next to another node, whose marks the
 * serializer writes there.
 */
type Neighbour = string | undefined;

const isBlank = (c: Neighbour): boolean => c === "" || c === " " || c === "\t";
/** Letters and digits around "_" keep it inside a word; another "_" does not, as the parser looks for a closing one regardless. */
const isWord = (c: Neighbour): boolean => c !== undefined && /[A-Za-z0-9]/.test(c);

/** Where a block's text stands. A heading and a table cell are one line of their own, so no line mark is read in them. */
export interface TextPlace {
    startsLine: boolean;
    /** A quote, whose text may open with a callout marker. */
    quote?: boolean;
}

/** The nodes of a block with their text escaped. */
export function escapedText(nodes: readonly InlineNode[], place: TextPlace): InlineNode[] {
    const [first, ...rest] = nodes;
    const text = typeof first?.text === "string" ? first.text : "";
    const marker = place.quote ? CALLOUT_MARKER.exec(text)?.[0] : undefined;
    if (!marker) return escapeNodes(nodes, place.startsLine, false);
    return [{ ...first, text: marker }, ...escapeNodes([{ ...first, text: text.slice(marker.length) }, ...rest], false, false)];
}

/** Stored text with each escaped character outside code given by `to`. */
const withEscapes = (markdown: string, to: (char: string) => string): string =>
    markdown.replace(ESCAPE_OR_CODE, (match: string, _fence, _span, escaped: string | undefined) => (match === UNDERLINE_GUARD ? "" : escaped === undefined ? match : to(escaped)));

/** Text of a stored line without the escapes, as the editor shows it. */
export const unescapedText = (markdown: string): string => withEscapes(markdown, (char) => char);

/**
 * Private-use characters stand for the escaped ones while the text is read: U+E000 plus the character's code. One already
 * in the text from that range gets U+E000 before it, which no escaped character becomes, so it comes back as it was.
 */
const HIDDEN = 0xe000;
const HIDDEN_RANGE = /[\ue000-\ue07f]/g;
const HIDDEN_OR_KEPT = /\ue000([\s\S])|[\ue001-\ue07f]/g;

/** `read` applied to a stored text in which an escaped character is a character of its own, so no mark is read in it. */
export function readingEscapes(markdown: string, read: (markdown: string) => string): string {
    const hidden = withEscapes(markdown.replace(HIDDEN_RANGE, "\ue000$&"), (char) => String.fromCharCode(HIDDEN + char.charCodeAt(0)));
    return read(hidden).replace(HIDDEN_OR_KEPT, (char, kept: string | undefined) => kept ?? String.fromCharCode(char.charCodeAt(0) - HIDDEN));
}

function escapeNodes(nodes: readonly InlineNode[], startsLine: boolean, inLink: boolean): InlineNode[] {
    // Whether a node after each one holds a "]", found in one pass from the end.
    const closesAfter = nodes.map(() => false);
    for (let index = nodes.length - 2; index >= 0; index--) closesAfter[index] = closesAfter[index + 1] || closes(nodes[index + 1]);
    let lineStart = startsLine;
    let firstLine = startsLine;
    return nodes.map((node, index) => {
        const atLineStart = lineStart;
        const afterLine = atLineStart && !firstLine;
        const text = node.text;
        if (typeof text !== "string") {
            lineStart = firstLine = false;
            return node.type === "link" ? { ...node, content: escapeNodes(inlineNodes(node.content), false, true) } : node;
        }
        lineStart = text.endsWith("\n");
        firstLine &&= !text;
        if (node.styles?.code) return node;
        const edge = (at: number): Neighbour => (inLink || (at >= 0 && at < nodes.length) ? undefined : "");
        const ctx = { atLineStart, afterLine, oneLine: !startsLine, inLink, before: edge(index - 1), after: edge(index + 1), closesLater: closesAfter[index], linkNext: nodes[index + 1]?.type === "link" };
        return { ...node, text: escapeRun(text, ctx) };
    });
}

/** Whether a node holds a "]" that could close a "[" before it. */
function closes(node: InlineNode): boolean {
    if (typeof node.text === "string") return !node.styles?.code && node.text.includes("]");
    return node.type === "link" || inlineNodes(node.content).some(closes);
}

interface RunContext {
    atLineStart: boolean;
    /** The run starts a line that another line of the block comes before. */
    afterLine: boolean;
    /** The block is one line of its own: a heading or a table cell. */
    oneLine: boolean;
    inLink: boolean;
    /** Neighbours of the run's first and last characters. */
    before: Neighbour;
    after: Neighbour;
    /** A later node of the block holds a "]". */
    closesLater: boolean;
    /** The next node is a link, which starts with "[". */
    linkNext: boolean;
}

function escapeRun(text: string, ctx: RunContext): string {
    const marked = new Set<number>();
    const guarded = new Set<number>();
    const markLine = (start: number, afterLine: boolean): void => {
        let at = start;
        while (isBlank(text[at])) at++;
        const end = text.indexOf("\n", at);
        const line = text.slice(at, end < 0 ? text.length : end);
        const number = NUMBERED.exec(line);
        if (number) marked.add(at + number[0].length);
        else if (LINE_MARKS.some((mark) => mark.test(line))) marked.add(at);
        else if (afterLine && UNDERLINE.test(line)) guarded.add(at);
    };
    if (ctx.atLineStart) markLine(0, ctx.afterLine);
    if (ctx.oneLine && ctx.after === "") {
        const hashes = closingHashes(text);
        if (hashes !== undefined) marked.add(hashes);
    }
    const lastClose = text.lastIndexOf("]");
    let out = "";
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (c === "\n" && i + 1 < text.length) markLine(i + 1, true);
        const before = i > 0 ? text[i - 1] : ctx.before;
        const after = i + 1 < text.length ? text[i + 1] : ctx.after;
        if (guarded.has(i)) out += UNDERLINE_GUARD;
        out += marked.has(i) || needsEscape(c, before, after, i < lastClose, ctx) ? `\\${c}` : c;
    }
    return out;
}

/** Where the run of "#" starts that the parser would take for a heading's closing one, if the heading ends with it. */
function closingHashes(text: string): number | undefined {
    let end = text.length;
    while (end > 0 && isBlank(text[end - 1])) end--;
    let start = end;
    while (start > 0 && text[start - 1] === "#") start--;
    return start < end && start > 0 && isBlank(text[start - 1]) ? start : undefined;
}

/** `closeAhead`: a "]" follows later in the run. */
function needsEscape(c: string, before: Neighbour, after: Neighbour, closeAhead: boolean, ctx: RunContext): boolean {
    switch (c) {
        case "\\":
            return after === undefined || after === "\n" || ESCAPABLE.includes(after);
        case "`":
            return true;
        case "*":
            return !(isBlank(before) && isBlank(after));
        case "_":
            return !(isWord(before) && isWord(after)) && !(isBlank(before) && isBlank(after));
        case "~":
            return before === undefined || after === undefined || before === "~" || after === "~";
        case "[":
            return ctx.inLink || ctx.closesLater || closeAhead;
        case "]":
            return ctx.inLink;
        case "!":
            return after === "[" || (after === undefined && ctx.linkNext);
        default:
            return false;
    }
}
