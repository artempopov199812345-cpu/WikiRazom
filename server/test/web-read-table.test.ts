// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import {
    buildReadTable,
    columnKind,
    compareCells,
    isEmptyCell,
    parseDateText,
    parseNumberText,
    TABLE_EXPAND_MIN_ROWS,
    TABLE_SEARCH_MIN_ROWS,
    TABLE_STICKY_MIN_ROWS,
} from "../../web/src/components/table/readTableModel.js";
import { orderedRows, type SortState, tableMatrix } from "../../web/src/editor/readmode/tables.js";

describe("parseNumberText: numbers as spreadsheets write them", () => {
    it.each([
        ["12", 12],
        ["-3", -3],
        ["−3", -3],
        ["3,5", 3.5],
        ["1 234,5", 1234.5],
        ["1 000", 1000],
        ["12,5%", 12.5],
        ["1.5", 1.5],
    ])("%s is %d", (text, value) => {
        expect(parseNumberText(text)).toBe(value);
    });

    it.each(["", "день", "1.234,5", "12 грн", "1e3", "3,4,5"])("%j is not a number", (text) => {
        expect(parseNumberText(text)).toBeNull();
    });
});

describe("parseDateText: calendar dates only", () => {
    it("reads dd.mm.yyyy and yyyy-mm-dd to the same day", () => {
        expect(parseDateText("03.09.2025")).toBe(parseDateText("2025-09-03"));
        expect(parseDateText("3.9.2025")).toBe(Date.UTC(2025, 8, 3));
    });

    it.each(["31.02.2025", "32.01.2025", "2025-13-01", "2025/01/05", "не дата", ""])("%j is not a date", (text) => {
        expect(parseDateText(text)).toBeNull();
    });
});

describe("columnKind: a column is a number or a date only when every filled cell is one", () => {
    it("numbers, dates and text", () => {
        expect(columnKind(["1 200,5", "980", "", "3,0"])).toBe("number");
        expect(columnKind(["12.03.2026", "01.02.2026", ""])).toBe("date");
        expect(columnKind(["1 день", "3 дні"])).toBe("text");
        expect(columnKind(["980", "1 день"])).toBe("text");
    });

    it("a column with no filled cell is text", () => {
        expect(columnKind(["", "  "])).toBe("text");
    });
});

describe("compareCells: ascending order of one column kind", () => {
    it("compares numbers by value, not by text", () => {
        expect(compareCells("number", "9", "10")).toBeLessThan(0);
        expect(compareCells("number", "1 000", "999")).toBeGreaterThan(0);
    });

    it("compares dates by day", () => {
        expect(compareCells("date", "01.02.2026", "12.01.2026")).toBeGreaterThan(0);
    });

    it("compares text with Ukrainian numeric collation", () => {
        expect(compareCells("text", "2", "10")).toBeLessThan(0);
        expect(compareCells("text", "Ґанок", "Яблуко")).toBeLessThan(0);
    });
});

describe("buildReadTable: header names, padding and kinds", () => {
    it("the last header row names the columns, and the body is the rest", () => {
        const table = buildReadTable(
            [
                ["Етап", "Відповідальний", "Термін"],
                ["Доступи", "IT-відділ", "1 день"],
                ["Навчання", "HR", "2 тижні"],
            ],
            1,
        );
        expect(table.headers).toEqual(["Етап", "Відповідальний", "Термін"]);
        expect(table.rows).toEqual([
            ["Доступи", "IT-відділ", "1 день"],
            ["Навчання", "HR", "2 тижні"],
        ]);
        expect(table.kinds).toEqual(["text", "text", "text"]);
    });

    it("without a header row the columns are numbered, and short rows are padded", () => {
        const table = buildReadTable([["а", "1"], ["б"]], 0);
        expect(table.headers).toEqual(["Колонка 1", "Колонка 2"]);
        expect(table.rows).toEqual([
            ["а", "1"],
            ["б", ""],
        ]);
        expect(table.kinds).toEqual(["text", "number"]);
    });

    it("an empty header cell gets the column number", () => {
        expect(buildReadTable([["", "Сума"], ["x", "5"]], 1).headers).toEqual(["Колонка 1", "Сума"]);
    });
});

describe("dash marks are empty cells, not values", () => {
    it.each(["", "  ", "-", "—", "–", " - "])("%j is empty", (text) => {
        expect(isEmptyCell(text)).toBe(true);
    });

    it.each(["0", "-3", "−3", "x-y"])("%j is a filled cell", (text) => {
        expect(isEmptyCell(text)).toBe(false);
    });

    it("a dash does not turn a number column into text, nor a date column", () => {
        expect(columnKind(["1 200", "-", "300"])).toBe("number");
        expect(columnKind(["12.03.2026", "—", "–"])).toBe("date");
    });

    it("a column of dashes only is text", () => {
        expect(columnKind(["-", "—"])).toBe("text");
    });
});

/** Body rows of a table element, with the given cell texts; the first cell of each row is the row's name. */
function bodyRows(rows: string[][]): HTMLTableRowElement[] {
    const table = document.createElement("table");
    const body = document.createElement("tbody");
    table.appendChild(body);
    for (const values of rows) {
        const row = document.createElement("tr");
        for (const text of values) {
            const cell = document.createElement("td");
            cell.textContent = text;
            row.appendChild(cell);
        }
        body.appendChild(row);
    }
    return Array.from(body.rows);
}

/** Names of the rows in the order orderedRows gives for one sort. */
function namesSorted(rows: string[][], sort: SortState): string[] {
    return orderedRows(bodyRows(rows), sort).map((row) => row.cells[0].textContent ?? "");
}

const asc = (column: number): SortState => ({ column, direction: "asc" });
const desc = (column: number): SortState => ({ column, direction: "desc" });

describe("orderedRows: a page sort compares by the kind of the column", () => {
    const sums = [
        ["Б", "300"],
        ["А", "1 200"],
        ["В", "-"],
        ["Г", "999"],
        ["Д", "-10"],
    ];

    it("numbers with spaces by value, and the dash last", () => {
        expect(namesSorted(sums, asc(1))).toEqual(["Д", "Б", "Г", "А", "В"]);
    });

    it("descending keeps the dash last in both directions", () => {
        expect(namesSorted(sums, desc(1))).toEqual(["А", "Г", "Б", "Д", "В"]);
    });

    it("dates by the calendar day, not by the day of the month", () => {
        const dates = [
            ["Б", "01.02.2026"],
            ["В", "03.12.2025"],
            ["А", "15.01.2026"],
            ["Г", "20.12.2025"],
            ["Д", "02.03.2026"],
            ["Е", "—"],
            ["Ж", ""],
        ];
        expect(namesSorted(dates, asc(1))).toEqual(["В", "Г", "А", "Б", "Д", "Е", "Ж"]);
        expect(namesSorted(dates, desc(1))).toEqual(["Д", "Б", "А", "Г", "В", "Е", "Ж"]);
    });

    it("percentages and the minus sign are numbers", () => {
        const percents = [
            ["А", "12,5%"],
            ["Б", "-3 %"],
            ["В", "+4 %"],
            ["Г", "−1 %"],
        ];
        expect(namesSorted(percents, asc(1))).toEqual(["Б", "Г", "В", "А"]);
    });

    it("text keeps Ukrainian numeric collation, and empty cells go last", () => {
        const names = [
            ["А", "10"],
            ["Б", "-"],
            ["В", "2"],
            ["Г", ""],
        ];
        expect(namesSorted(names, asc(1))).toEqual(["В", "А", "Б", "Г"]);
    });

    it("rows with equal values keep their first-seen order", () => {
        const equal = [
            ["А", "5"],
            ["Б", "5"],
            ["В", "3"],
            ["Г", "5"],
        ];
        expect(namesSorted(equal, asc(1))).toEqual(["В", "А", "Б", "Г"]);
        expect(namesSorted(equal, desc(1))).toEqual(["А", "Б", "Г", "В"]);
    });
});

describe("expanded and sticky thresholds", () => {
    it("the controls follow the spec's row counts", () => {
        expect(TABLE_EXPAND_MIN_ROWS).toBe(5);
        expect(TABLE_SEARCH_MIN_ROWS).toBe(8);
        expect(TABLE_STICKY_MIN_ROWS).toBe(12);
    });
});

describe("tableMatrix: the text of a table for copying", () => {
    it("keeps every text in its column beside merged cells, whose text comes once", () => {
        const host = document.createElement("div");
        host.innerHTML =
            '<table><tr><th colspan="2">План</th><th>Стан</th></tr><tr><td rowspan="2">Травень</td><td>1</td><td>так</td></tr><tr><td>2</td><td>ні</td></tr><tr><td rowspan="9">x</td></tr></table>';
        expect(tableMatrix(host.querySelector("table")!)).toEqual([
            ["План", "", "Стан"],
            ["Травень", "1", "так"],
            ["", "2", "ні"],
            ["x"],
        ]);
        expect(tableMatrix(host.querySelector("table")!, { repeatMerged: true }).slice(0, 3)).toEqual([
            ["План", "План", "Стан"],
            ["Травень", "1", "так"],
            ["Травень", "2", "ні"],
        ]);
    });
});
