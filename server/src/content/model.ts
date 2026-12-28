/**
 * The editor's document as the Markdown writers of this folder see it. Loose on purpose: BlockNote's own types stay in the
 * editor. Pure: the browser bundle uses it as well.
 */

export interface MarkdownBlock {
    type: string;
    props?: Record<string, unknown>;
    content?: unknown;
    children?: MarkdownBlock[];
}

export interface InlineNode {
    type?: string;
    text?: unknown;
    href?: unknown;
    content?: unknown;
    styles?: Record<string, unknown>;
    [key: string]: unknown;
}

export interface TableContent {
    rows: readonly { cells: readonly unknown[] }[];
    headerRows?: number;
    headerCols?: number;
}

export interface CellNode {
    content: unknown;
    props: Record<string, unknown>;
}

export function inlineNodes(content: unknown): InlineNode[] {
    if (typeof content === "string") return content ? [{ type: "text", text: content, styles: {} }] : [];
    if (!Array.isArray(content)) return [];
    return content.filter((node: unknown): node is InlineNode => typeof node === "object" && node !== null);
}

export function plainText(content: unknown): string {
    if (typeof content === "string") return content;
    if (!Array.isArray(content)) return "";
    return content
        .map((node: unknown) => {
            if (typeof node === "string") return node;
            if (node && typeof node === "object") {
                const item = node as InlineNode;
                return typeof item.text === "string" ? item.text : plainText(item.content);
            }
            return "";
        })
        .join("");
}

export const LINE_BREAK = "\n";

/**
 * Inline content with each line break a node of its own, outside the styles and links of the lines it parts and without
 * spaces around it: the editor and Markdown read a break at the edge of a style or a link differently.
 */
export function splitLines(content: unknown): InlineNode[] {
    const nodes = inlineNodes(content).flatMap((node) => {
        if (typeof node.text === "string") return joinLines(node.text.split(LINE_BREAK).map((text) => (text ? [{ ...node, text }] : [])));
        const lines: InlineNode[][] = [[]];
        for (const part of splitLines(node.content)) {
            if (part.text === LINE_BREAK) lines.push([]);
            else lines.at(-1)!.push(part);
        }
        return joinLines(lines.map((line) => (line.length > 0 ? [{ ...node, content: line }] : [])));
    });
    return nodes
        .map((node, index) => {
            if (typeof node.text !== "string" || node.text === LINE_BREAK) return node;
            const text = nodes[index - 1]?.text === LINE_BREAK ? node.text.trimStart() : node.text;
            return { ...node, text: nodes[index + 1]?.text === LINE_BREAK ? text.trimEnd() : text };
        })
        .filter((node) => node.text !== "");
}

const joinLines = (lines: readonly InlineNode[][]): InlineNode[] =>
    lines.flatMap((line, index) => (index === 0 ? line : [{ type: "text", text: LINE_BREAK, styles: {} }, ...line]));

export interface Run<T> {
    value: T;
    nodes: InlineNode[];
}

/** Neighbours of one value as one run. A link whose text has more than one becomes a link for each. */
export function runsOf<T>(nodes: readonly InlineNode[], valueOf: (node: InlineNode) => T, same: (a: T, b: T) => boolean): Run<T>[] {
    const runs: Run<T>[] = [];
    const add = (node: InlineNode, value: T): void => {
        const last = runs.at(-1);
        if (last && same(last.value, value)) last.nodes.push(node);
        else runs.push({ value, nodes: [node] });
    };
    for (const node of nodes) {
        if (node.type === "link") for (const part of runsOf(inlineNodes(node.content), valueOf, same)) add({ ...node, content: part.nodes }, part.value);
        else add(node, valueOf(node));
    }
    return runs;
}

export function tableOf(block: MarkdownBlock): TableContent | undefined {
    const content = block.content as TableContent | undefined;
    return block.type === "table" && Array.isArray(content?.rows) ? content : undefined;
}

/** A cell with its properties; the short form of a cell is its text alone. */
export function cellOf(cell: unknown): CellNode {
    const { type, content, props } = (cell ?? {}) as { type?: unknown; content?: unknown; props?: Record<string, unknown> };
    return type === "tableCell" ? { content, props: props ?? {} } : { content: cell, props: {} };
}

/** The block with `change` applied to its running text: its own, or that of each table cell. Code is not running text. */
export function mapInline<T extends MarkdownBlock>(block: T, change: (content: unknown, cell?: CellNode) => unknown): T {
    const table = tableOf(block);
    if (table) {
        const rows = table.rows.map((row) => ({
            ...row,
            cells: row.cells.map((cell) => {
                const { content, props } = cellOf(cell);
                return { type: "tableCell", props, content: change(content, { content, props }) };
            }),
        }));
        return { ...block, content: { ...table, rows } };
    }
    const hasText = typeof block.content === "string" || Array.isArray(block.content);
    return hasText && block.type !== "codeBlock" ? { ...block, content: change(block.content) } : block;
}
