/**
 * Table helpers of read mode: finding the tables of the page, the text of their cells, and the visual order of a sort.
 * The rows belong to BlockNote's table view. Only their order in the DOM changes, never the document. ProseMirror does
 * not read DOM changes while the editor is not editable, so the order it draws is left alone.
 */
import { columnKind, compareCells, isEmptyCell, TABLE_STICKY_MIN_ROWS } from "../../components/table/readTableModel";

export type SortDirection = "asc" | "desc";

export interface SortState {
    column: number;
    direction: SortDirection;
}

/** A table of the page with the controls read mode gives it. Found again after every change of the page. */
export interface TableEntry {
    /** Stable for the same table; used as the React key of its controls. */
    id: number;
    table: HTMLTableElement;
    /** The block that holds the table (`.bn-block-content`). The toolbar host is appended to it. */
    block: HTMLElement;
    toolbarHost: HTMLElement;
    /** Number of leading rows made of header cells. */
    headerCount: number;
    /** Rows of the table at the last scan. A change of it re-renders the controls (their rules depend on it). */
    rowCount: number;
    /** Header cells of the last header row, one per column; empty when the table cannot be sorted. */
    sortCells: HTMLTableCellElement[];
    /** One control host inside each sortable header cell. */
    sortHosts: HTMLElement[];
}

const tableIds = new WeakMap<HTMLTableElement, number>();
const hosts = new WeakMap<Element, HTMLElement>();
/** Order of the rows as they were first seen: a reset returns to it. */
const firstOrder = new WeakMap<HTMLTableRowElement, number>();
let idCounter = 0;
let rowCounter = 0;

function idFor(table: HTMLTableElement): number {
    let id = tableIds.get(table);
    if (id === undefined) {
        id = ++idCounter;
        tableIds.set(table, id);
    }
    return id;
}

/** The host of the controls of one owner (a block or a header cell). Created once, marked as read-mode UI. */
function hostFor(owner: Element, className: string): HTMLElement {
    let host = hosts.get(owner);
    if (!host) {
        host = document.createElement("div");
        host.className = className;
        host.setAttribute("data-readmode-ui", "");
        hosts.set(owner, host);
    }
    return host;
}

/** Text of one cell: its paragraphs joined by a space, whitespace collapsed to single spaces. */
export function cellText(cell: Element | undefined): string {
    if (!cell) return "";
    const paragraphs = cell.querySelectorAll("p");
    const raw = paragraphs.length > 0 ? Array.from(paragraphs, (paragraph) => paragraph.textContent ?? "").join(" ") : (cell.textContent ?? "");
    return raw.replace(/\s+/g, " ").trim();
}

/**
 * Text of every position of the table, row by row, in the order the rows are shown now. A merged cell gives its text once,
 * at its top left position, and leaves the others it covers empty, so every text stays in its column. With `repeatMerged`
 * it fills them all, for a view that sorts or filters the rows apart.
 */
export function tableMatrix(table: HTMLTableElement, { repeatMerged = false } = {}): string[][] {
    const rows = Array.from(table.rows);
    const matrix: string[][] = rows.map(() => []);
    rows.forEach((row, r) => {
        let column = 0;
        for (const cell of Array.from(row.cells)) {
            while (matrix[r][column] !== undefined) column++;
            const bottom = Math.min(rows.length, r + cell.rowSpan);
            const text = cellText(cell);
            for (let covered = r; covered < bottom; covered++) {
                for (let offset = 0; offset < cell.colSpan; offset++) matrix[covered][column + offset] = repeatMerged || (covered === r && offset === 0) ? text : "";
            }
            column += cell.colSpan;
        }
    });
    return matrix.map((row) => Array.from(row, (text) => text ?? ""));
}

function hasMergedCells(table: HTMLTableElement): boolean {
    return Array.from(table.rows).some((row) => Array.from(row.cells).some((cell) => cell.colSpan > 1 || cell.rowSpan > 1));
}

/** Leading rows whose cells are all header cells. */
export function leadingHeaderRows(table: HTMLTableElement): number {
    let count = 0;
    for (const row of Array.from(table.rows)) {
        const cells = Array.from(row.cells);
        if (cells.length === 0 || !cells.every((cell) => cell.tagName === "TH")) break;
        count += 1;
    }
    return count;
}

/**
 * Marks a long table so its header stays on top while the body scrolls: the header rows get a sticky offset (the
 * heights of the header rows above them). Short tables get no marks. Read mode only: the marks are removed with the rest.
 */
function markStickyHeader(entry: TableEntry): void {
    const long = entry.table.rows.length > TABLE_STICKY_MIN_ROWS;
    entry.block.toggleAttribute("data-readmode-long", long);
    let top = 0;
    Array.from(entry.table.rows)
        .slice(0, entry.headerCount)
        .forEach((row) => {
            if (!long) {
                row.removeAttribute("data-readmode-head");
                row.style.removeProperty("--readmode-head-top");
                return;
            }
            row.setAttribute("data-readmode-head", "");
            row.style.setProperty("--readmode-head-top", `${top}px`);
            top += row.offsetHeight;
        });
}

/** Removes the sticky marks of a table: the block attribute and the header rows' offsets. */
export function clearStickyHeader(entry: TableEntry): void {
    entry.block.removeAttribute("data-readmode-long");
    for (const row of Array.from(entry.table.rows).slice(0, entry.headerCount)) {
        row.removeAttribute("data-readmode-head");
        row.style.removeProperty("--readmode-head-top");
    }
}

/** Finds the tables of the page in document order, with their controls. The controls are reused between scans. */
export function scanTables(root: ParentNode): TableEntry[] {
    const entries: TableEntry[] = [];
    for (const block of root.querySelectorAll<HTMLElement>('.bn-block-content[data-content-type="table"]')) {
        const table = block.querySelector("table");
        if (!table) continue;
        for (const row of Array.from(table.rows)) {
            if (!firstOrder.has(row)) firstOrder.set(row, ++rowCounter);
        }

        const headerCount = leadingHeaderRows(table);
        // A table can be sorted when it has a header row, at least two rows below it, and no cell that ties rows or columns together.
        const sortable = headerCount > 0 && table.rows.length - headerCount >= 2 && !hasMergedCells(table);
        const sortCells = sortable ? Array.from(table.rows[headerCount - 1].cells) : [];

        const toolbarHost = hostFor(block, "readmode-table-tools");
        if (toolbarHost.parentNode !== block) block.appendChild(toolbarHost);

        const sortHosts = sortCells.map((cell) => {
            const host = hostFor(cell, "readmode-sort-host");
            if (host.parentNode !== cell) cell.appendChild(host);
            cell.setAttribute("data-readmode-sort", "");
            return host;
        });

        const entry: TableEntry = { id: idFor(table), table, block, toolbarHost, headerCount, rowCount: table.rows.length, sortCells, sortHosts };
        markStickyHeader(entry);
        entries.push(entry);
    }
    return entries;
}

/** True when two scans found the same tables with the same controls. */
export function sameEntries(a: TableEntry[], b: TableEntry[]): boolean {
    return (
        a.length === b.length &&
        a.every((entry, index) => {
            const other = b[index];
            return (
                entry.table === other.table &&
                entry.block === other.block &&
                entry.toolbarHost === other.toolbarHost &&
                entry.headerCount === other.headerCount &&
                entry.rowCount === other.rowCount &&
                sameList(entry.sortCells, other.sortCells) &&
                sameList(entry.sortHosts, other.sortHosts)
            );
        })
    );
}

function sameList<T>(a: T[], b: T[]): boolean {
    return a.length === b.length && a.every((item, index) => item === b[index]);
}

/**
 * Body rows in the order the sort gives. The kind of the column (number, date or text) decides how its cells compare,
 * the same as in the expanded view. Empty cells, dashes included, go last in both directions. Ties keep the first-seen
 * order. No sort: the first-seen order.
 */
export function orderedRows(rows: HTMLTableRowElement[], sort: SortState | null): HTMLTableRowElement[] {
    const firstSeen = (a: HTMLTableRowElement, b: HTMLTableRowElement) => (firstOrder.get(a) ?? 0) - (firstOrder.get(b) ?? 0);
    if (!sort) return [...rows].sort(firstSeen);
    const sign = sort.direction === "asc" ? 1 : -1;
    const keyed = rows.map((row) => ({ row, text: cellText(row.cells[sort.column]) }));
    const kind = columnKind(keyed.map((item) => item.text));
    keyed.sort((a, b) => {
        const aEmpty = isEmptyCell(a.text);
        const bEmpty = isEmptyCell(b.text);
        if (aEmpty || bEmpty) return aEmpty === bEmpty ? firstSeen(a.row, b.row) : aEmpty ? 1 : -1;
        return sign * compareCells(kind, a.text, b.text) || firstSeen(a.row, b.row);
    });
    return keyed.map((item) => item.row);
}

/** Puts the body rows of a table in the order of the sort. Touches the DOM only when the order actually differs. */
export function applyRowOrder(entry: TableEntry, sort: SortState | null): void {
    const rows = Array.from(entry.table.rows).slice(entry.headerCount);
    if (rows.length === 0) return;
    const target = orderedRows(rows, sort);
    if (target.every((row, index) => row === rows[index])) return;
    const parent = rows[0].parentNode;
    if (!parent) return;
    for (const row of target) parent.appendChild(row);
}

/** aria-sort of the sortable header cells: the sorted column names its direction, the others say "none". */
export function syncSortHeaders(entry: TableEntry, sort: SortState | null): void {
    for (const cell of entry.sortCells) {
        const direction = sort && sort.column === cell.cellIndex ? sort.direction : null;
        cell.setAttribute("aria-sort", direction === null ? "none" : direction === "asc" ? "ascending" : "descending");
    }
}
