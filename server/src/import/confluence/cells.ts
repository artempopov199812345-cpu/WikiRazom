/**
 * Text of a table cell for a table stored as HTML, where Markdown is not read: the Markdown of the cell's blocks becomes
 * inline content, a line for each paragraph, list item, table row and line of code. Pure.
 */
import { getDefaults, Lexer, type Token, Tokenizer, type Tokens } from "marked";
import type { Colors } from "../../content/colors.js";
import { groupTagged } from "../../content/inline-tags.js";
import { type InlineNode, LINE_BREAK } from "../../content/model.js";

type Styles = Record<string, unknown>;

const FENCE = /^`{3,}/;
const HEADING = /^#{1,6} /;
/** Marks of a quote, with the line that names the kind of a callout. */
const QUOTE = /^(?:> ?)+(?:\[![A-Z]+\]$)?/;
const TABLE_RULE = /^\|(?: ?:?-+:? ?\|)+$/;
const TABLE_EDGES = /^\| ?| ?\|$/g;
/** A backslash that is not escaped itself: a hard break. */
const HARD_BREAK = /(?:^|[^\\])(?:\\\\)*\\$/;

export function cellContent(blocks: readonly string[]): InlineNode[] {
    const lines: InlineNode[][] = [];
    let fence = "";
    let open = "";
    for (const line of blocks.join("\n").split("\n").map((text) => text.trim())) {
        if (fence) {
            if (line === fence) fence = "";
            else lines.push([textNode(line, { code: true })]);
        } else if (HARD_BREAK.test(line)) {
            open += `${line}\n`;
        } else {
            fence = FENCE.exec(line)?.[0] ?? "";
            const text = (open + line).replace(QUOTE, "");
            open = "";
            if (fence || !text || TABLE_RULE.test(text)) continue;
            lines.push(HEADING.test(text) ? inline(text.replace(HEADING, ""), { bold: true }) : inline(text.replace(TABLE_EDGES, "")));
        }
    }
    return lines.flatMap((line, index) => (index === 0 ? line : [textNode(LINE_BREAK), ...line]));
}

/**
 * Reads the Markdown this importer writes. A literal marker is escaped there, so any other starts or ends a style wherever
 * it stands, also inside a word, where Markdown would not read it. An address is a link only if the source made it one.
 */
class CellTokenizer extends Tokenizer {
    override emStrong(src: string): Tokens.Em | Tokens.Strong | undefined {
        if (src.startsWith("**")) return { type: "strong", raw: "**", text: "", tokens: [] };
        return src.startsWith("*") ? { type: "em", raw: "*", text: "", tokens: [] } : undefined;
    }

    override del(src: string): Tokens.Del | undefined {
        return src.startsWith("~~") ? { type: "del", raw: "~~", text: "", tokens: [] } : undefined;
    }

    override url(): undefined {
        return undefined;
    }
}

const inline = (markdown: string, styles?: Styles): InlineNode[] => nodesOf(Lexer.lexInline(markdown, { ...getDefaults(), tokenizer: new CellTokenizer() }), styles);

const textNode = (text: string, styles: Styles = {}): InlineNode => ({ type: "text", text, styles });

/** Token types that turn a style on or off for the text after them. */
const MARKERS: Readonly<Record<string, string>> = { strong: "bold", em: "italic", del: "strike" };

function nodesOf(tokens: readonly Token[], outer: Styles = {}): InlineNode[] {
    let styles = outer;
    const grouped: Token[] = groupTagged(tokens);
    return grouped.flatMap((token): InlineNode[] => {
        const marker = MARKERS[token.type];
        if (marker) {
            styles = { ...styles, [marker]: !styles[marker] };
            return [];
        }
        const nested = (more: Styles = {}): InlineNode[] => nodesOf(("tokens" in token && token.tokens) || [], { ...styles, ...more });
        switch (token.type) {
            case "colored": {
                const { text, background } = token.colors as Colors;
                return nested({ ...(text ? { textColor: text } : {}), ...(background ? { backgroundColor: background } : {}) });
            }
            case "underlined":
                return nested({ underline: true });
            case "link":
                return [{ type: "link", href: token.href, content: nested() }];
            case "br":
                return [textNode(LINE_BREAK, styles)];
            case "codespan":
                return [textNode(token.text, { ...styles, code: true })];
            default:
                return [textNode("text" in token ? String(token.text) : token.raw, styles)];
        }
    });
}
