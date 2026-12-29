/**
 * Tables that Markdown has no form for: with merged cells, a cell with a fill, or a line break inside a cell. Such a table
 * is stored as HTML, a row on each line and no blank line inside:
 *
 *   <table>
 *   <tr><th colspan="2">Plan</th></tr>
 *   <tr><td rowspan="2">May</td><td style="background-color: green">Done</td></tr>
 *   <tr><td>First line<br>second line</td></tr>
 *   </table>
 *
 * BlockNote reads this form but writes every table with pipes, so the editor and the server's normalizer serialize through
 * withHtmlTables. Any other table stays a pipe table. Pure: the browser bundle uses it as well.
 */
import { backgroundColor, type PaletteColor } from "./colors.js";
import { inlineHtml } from "./inline-html.js";
import { cellOf, type InlineNode, inlineNodes, LINE_BREAK, mapInline, type MarkdownBlock, plainText, splitLines, type TableContent, tableOf } from "./model.js";

export interface HtmlCell {
    /** Inline content; a line break in its text is one in the cell. */
    content: unknown;
    header?: boolean;
    colspan?: number;
    rowspan?: number;
    background?: PaletteColor;
}

/**
 * The table as HTML; each row holds its own cells, without the places that cells merged from above or the left cover.
 * The editor has header cells only as whole rows at the top and whole columns at the left, so any other one is bold text.
 */
export function tableHtml(table: readonly (readonly HtmlCell[])[]): string {
    const rows = withoutCoveredRows(table);
    const headerRows = countLeading(rows, (row) => row.every((cell) => cell.header));
    const columns = rows[0]?.map((_, index) => index) ?? [];
    // A row that is all header cells below the first rows would read as one more header row.
    const headerCols = countLeading(columns, (index) => rows.every((row, r) => row[index]?.header && (r < headerRows || row.length > index + 1)));
    const lines = rows.map((row, r) => `<tr>${row.map((cell, c) => cellTag(cell, r < headerRows || c < headerCols)).join("")}</tr>`);
    return ["<table>", ...lines, "</table>"].join("\n");
}

function cellTag({ content, header, colspan = 1, rowspan = 1, background }: HtmlCell, isHeader: boolean): string {
    const tag = isHeader ? "th" : "td";
    const attributes = [
        colspan > 1 ? ` colspan="${colspan}"` : "",
        rowspan > 1 ? ` rowspan="${rowspan}"` : "",
        background ? ` style="background-color: ${background}"` : "",
    ].join("");
    const lines = cellLines(content);
    const html = inlineHtml(header && !isHeader ? bold(lines) : lines, (text) => text.replace(LINE_BREAK, "<br>"));
    return `<${tag}${attributes}>${html.trim()}</${tag}>`;
}

/** Inline code and line breaks take no other style. */
function bold(nodes: readonly InlineNode[]): InlineNode[] {
    return nodes.map((node) => {
        if (typeof node.text !== "string") return { ...node, content: bold(inlineNodes(node.content)) };
        return node.styles?.code || node.text === LINE_BREAK ? node : { ...node, styles: { ...node.styles, bold: true } };
    });
}

/** Drops the rows that merged cells cover whole: the editor would give such a row a cell of its own. */
function withoutCoveredRows(table: readonly (readonly HtmlCell[])[]): HtmlCell[][] {
    return table
        .map((row, index) => row.map((cell) => ({ ...cell, rowspan: table.slice(index, index + (cell.rowspan ?? 1)).filter((covered) => covered.length > 0).length })))
        .filter((row) => row.length > 0);
}

function countLeading<T>(items: readonly T[], test: (item: T) => boolean): number {
    const end = items.findIndex((item) => !test(item));
    return end === -1 ? items.length : end;
}

/** Text of a cell line by line, with no line break at the edges. */
function cellLines(content: unknown): InlineNode[] {
    const nodes = splitLines(content);
    const blank = (node: InlineNode): boolean => plainText([node]).trim() === "";
    const start = countLeading(nodes, blank);
    return nodes.slice(start, nodes.length - countLeading(nodes.slice(start).reverse(), blank));
}

const hasLines = (content: unknown): boolean => plainText(content).includes(LINE_BREAK);

const PLACEHOLDER = "WRZHTMLTABLE";
const PLACEHOLDERS = new RegExp(String.raw`^${PLACEHOLDER}(\d+)$`, "gm");

/**
 * A serializer that keeps such tables: `serialize` gets a placeholder paragraph in place of each, and the table goes back
 * into the text it returns. A paragraph has the blank line after it that ends HTML. Other tables pass through.
 */
export function withHtmlTables<T extends MarkdownBlock>(serialize: (blocks: T[]) => string): (blocks: T[]) => string {
    return (blocks) => {
        const tables: string[] = [];
        const mask = (block: T): T => {
            // A break at the edge of a cell shows nothing, and would split the row of a pipe table.
            const own = mapInline(block, (content, cell) => (cell && hasLines(content) ? cellLines(content) : content));
            const masked = block.children?.length ? { ...own, children: (block.children as T[]).map(mask) } : own;
            const rows = htmlCells(tableOf(own));
            if (!rows.some((row) => row.some(needsHtml))) return masked;
            tables.push(tableHtml(rows));
            return { ...masked, type: "paragraph", props: {}, content: [{ type: "text", text: `${PLACEHOLDER}${tables.length - 1}`, styles: {} }] };
        };
        const markdown = serialize(blocks.map(mask));
        if (tables.length === 0) return markdown;
        return markdown.replace(PLACEHOLDERS, (placeholder, index: string) => tables[Number(index)] ?? placeholder);
    };
}

function htmlCells(table: TableContent | undefined): HtmlCell[][] {
    const { rows = [], headerRows = 0, headerCols = 0 } = table ?? {};
    // The editor counts every row of header cells alone, also one left with its header column by the cells merged beside it.
    const columnOnly = rows.map((row) => row.cells.length <= headerCols);
    let headersLeft = headerRows - columnOnly.filter(Boolean).length;
    return rows.map((row, r) => {
        const isHeaderRow = !columnOnly[r] && headersLeft-- > 0;
        return row.cells.map((cell, c) => {
            const { content, props } = cellOf(cell);
            return {
                content,
                header: isHeaderRow || c < headerCols,
                colspan: spanOf(props.colspan),
                rowspan: spanOf(props.rowspan),
                background: backgroundColor(props.backgroundColor),
            };
        });
    });
}

const spanOf = (value: unknown): number => (typeof value === "number" && value > 1 ? Math.floor(value) : 1);

/** True for what a pipe table cannot hold. */
function needsHtml({ content, colspan = 1, rowspan = 1, background }: HtmlCell): boolean {
    return colspan > 1 || rowspan > 1 || background !== undefined || hasLines(content);
}
