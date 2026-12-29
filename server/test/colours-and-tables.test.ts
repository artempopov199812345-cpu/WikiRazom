/** Coloured text and tables with merged cells: the palette, the stored forms, and the code that reads the text of a page. */
import { describe, expect, it } from "vitest";
import { backgroundColor, colorRuns, colorTag, cssColors, PALETTE, textColor } from "../src/content/colors.js";
import { groupTagged, plainTags } from "../src/content/inline-tags.js";
import { scanDocument } from "../src/content/markdown-scan.js";
import { type HtmlCell, tableHtml } from "../src/content/tables.js";
import { validateContent } from "../src/content/validate.js";
import { normalizeMarkdown } from "../src/markdown.js";
import { markdownToPlain } from "../src/search/text.js";

describe("the palette", () => {
    it("keeps its own names and knows common CSS names", () => {
        for (const color of PALETTE) expect([textColor(color), backgroundColor(color)]).toEqual([color, color]);
        expect([textColor(" Navy "), textColor("magenta"), backgroundColor("grey")]).toEqual(["blue", "pink", "gray"]);
        expect([textColor("black"), textColor("inherit"), textColor("constructor"), textColor(undefined), textColor(7)]).toEqual([undefined, undefined, undefined, undefined, undefined]);
    });

    it.each([
        ["rgb(255,0,0)", "red"], ["#f00", "red"], ["#FF0000", "red"], ["rgb(255, 102, 0)", "orange"], ["rgb(153,51,0)", "brown"], ["#dfab01", "yellow"],
        ["rgb(51,153,102)", "green"], ["rgb(0,51,102)", "blue"], ["rgb(0 0 255 / 50%)", "blue"], ["rgb(0,32,96)", "blue"], ["#6940a5", "purple"], ["rgb(255,0,255)", "pink"], ["#ad1a45", "red"],
    ])("reads the text colour %s as %s", (value, name) => {
        expect(textColor(value)).toBe(name);
    });

    it.each(["rgb(23,43,77)", "rgb(0,0,0)", "#495057", "rgb(51,51,51)", "rgb(255,255,255)", "#fff", "rgba(255,0,0,0)", "var(--x)"])("reads the text colour %s as ordinary text", (value) => {
        expect(textColor(value)).toBeUndefined();
    });

    it("reads pale tints as highlights, and white as none", () => {
        const names = ["#ebeced", "#fbe4e4", "#f6e9d9", "#fbf3db", "#ddedea", "#ddebf1", "#eae4f2", "#f4dfeb"].map(backgroundColor);
        expect(names).toEqual(["gray", "red", "orange", "yellow", "green", "blue", "purple", "pink"]);
        expect(["#fff", "rgb(250,250,250)", "transparent", "rgba(0, 0, 0, 0)"].map(backgroundColor)).toEqual([undefined, undefined, undefined, undefined]);
    });

    it("reads a style attribute, a background apart from a text colour", () => {
        expect(cssColors("font-size: 12px; COLOR: rgb(255,0,0) !important; background: yellow")).toEqual({ text: "red", background: "yellow" });
        expect(cssColors("background-color: green;border-color: red")).toEqual({ background: "green" });
        expect(cssColors(undefined)).toEqual({});
    });
});

describe("coloured text", () => {
    it("makes one run of neighbours with one colour, whatever their other styles; a space goes with the text before it", () => {
        const text = (value: string, styles = {}) => ({ type: "text", text: value, styles });
        const runs = colorRuns([text(" ", { textColor: "blue" }), text("a", { textColor: "red" }), text(" "), text("b", { textColor: "#f00", bold: true }), text(" ", { backgroundColor: "blue" }), text("c", { textColor: "default" })]);
        expect(runs.map((run) => [run.colors, run.nodes.length])).toEqual([[{}, 1], [{ text: "red" }, 3], [{ background: "blue" }, 1], [{}, 1]]);
    });

    it("leaves a space without the highlight of its neighbours out of their run", () => {
        const text = (value: string, styles = {}) => ({ type: "text", text: value, styles });
        const marked = { textColor: "red", backgroundColor: "yellow" };
        expect(colorRuns([text("a", marked), text(" "), text("b", marked)]).map((run) => run.colors.background)).toEqual(["yellow", undefined, "yellow"]);
        expect(colorRuns([text("a", marked), text(" ", { backgroundColor: "yellow" }), text("b", marked)])).toHaveLength(1);
    });

    it("groups the tokens of a lexer between two tags, nested tags included, and keeps an unclosed run", () => {
        const html = (raw: string) => ({ type: "html", raw });
        const x = { type: "text", raw: "x" };
        expect(groupTagged([html(colorTag({ text: "red" })), x, html(colorTag({ background: "blue" })), x, html("</span>"), html("</span>"), x])).toEqual([
            { type: "colored", raw: "", colors: { text: "red" }, tokens: [x, { type: "colored", raw: "", colors: { background: "blue" }, tokens: [x] }] },
            x,
        ]);
        expect(groupTagged([html("<span class='a'>"), x])).toEqual([{ type: "colored", raw: "", colors: {}, tokens: [x] }]);
        expect(groupTagged([html("<u>"), html("<span>"), x, html("</span>"), html("</u>")])).toEqual([
            { type: "underlined", raw: "", tokens: [{ type: "colored", raw: "", colors: {}, tokens: [x] }] },
        ]);
        expect(groupTagged([html("</span>"), html("<b>")])).toEqual([html("</span>"), html("<b>")]);
    });

    it.each([
        ['Термін <span style="color: red">завтра о **12:00**</span>, не раніше'],
        ['## Розділ <span style="color: blue">перший</span>'],
        ['* <span style="background-color: yellow">пункт</span>\n  * <span style="color: red; background-color: yellow">вкладений</span>'],
        ['<span style="color: red">[лінк](/p/1)</span> і <span style="color: green">*курсив*</span>'],
        ['| А                                 | Б          |\n| --------------------------------- | ---------- |\n| <span style="color: red">x</span> | y          |'],
        ['<details>\n<summary>Згортка <span style="color: red"><strong>важлива</strong></span></summary>\n\nТекст\n\n</details>'],
        ['> [!NOTE]\n> <span style="color: red">Увага</span>, текст'],
    ])("is stored as it was written: %s", async (markdown) => {
        expect(await normalizeMarkdown(markdown)).toBe(markdown);
    });

    it("brings other ways to write a colour to the stored form", async () => {
        const written: [string, string][] = [
            ['**<span style="color:#FF0000">x</span>**', '<span style="color: red">**x**</span>'],
            ['<span data-style-type="textColor" data-value="red">x</span>', '<span style="color: red">x</span>'],
            ['<p style="color: rgb(255,0,0)">x <b>y</b></p>', '<span style="color: red">x **y**</span>'],
            ['<span style="color: red">a <span style="color: blue">b</span> c</span>', '<span style="color: red">a </span><span style="color: blue">b</span><span style="color: red"> c</span>'],
            ['<span style="color: rgb(23,43,77)">звичайний</span> <span style="font-size: 20px">текст</span>', "звичайний текст"],
            ['<span style="color: red">**a**\\\n</span> b', '<span style="color: red">**a**</span>\\\nb'],
            ['<span style="color: red">a `код` b</span>', '<span style="color: red">a </span>`код`<span style="color: red"> b</span>'],
            ['<span style="color: red">**раз** два</span>', '<span style="color: red">**раз** два</span>'],
            ['**Термін <span style="color: red">завтра</span> о 12**', '**Термін** <span style="color: red">**завтра**</span> **о 12**'],
            ['[<span style="color: red">лінк</span>](/p/1)', '<span style="color: red">[лінк](/p/1)</span>'],
        ];
        for (const [from, to] of written) {
            expect(await normalizeMarkdown(from)).toBe(to);
            expect(await normalizeMarkdown(to)).toBe(to);
        }
    });

    it("leaves tags inside code as text", async () => {
        const code = '```html\n<span style="color: #ff0000">x</span>\n```\n\n`<span style="color: #ff0000">`';
        expect(await normalizeMarkdown(code)).toBe(code);
    });
});

const MERGED = [
    "<table>",
    '<tr><th colspan="2">Шапка</th></tr>',
    '<tr><td rowspan="2" style="background-color: red">А<br>Б <strong>ж</strong> <a href="/p/1?a=1&amp;b=2">л</a> <span style="color: blue">с</span></td><td><a href="/p/2">к</a><br>1 &lt; 2 | *z*</td></tr>',
    "<tr><td></td></tr>",
    "</table>",
].join("\n");

describe("tableHtml", () => {
    const cell = (content: unknown, more: Partial<HtmlCell> = {}): HtmlCell => ({ content, ...more });
    const header = (content: unknown, more: Partial<HtmlCell> = {}): HtmlCell => cell(content, { header: true, ...more });

    it("keeps header cells as whole rows at the top and whole columns at the left; any other is bold", () => {
        expect(tableHtml([[header("А"), header("Б")], [header("в"), cell("1")], [header("г"), cell("2")]])).toBe(
            "<table>\n<tr><th>А</th><th>Б</th></tr>\n<tr><th>в</th><td>1</td></tr>\n<tr><th>г</th><td>2</td></tr>\n</table>",
        );
        const section = tableHtml([[header("А"), header("Б")], [cell("1"), cell("2")], [header("Розділ", { colspan: 2 })], [header(""), cell("3")]]);
        expect(section).toContain('<tr><td colspan="2"><strong>Розділ</strong></td></tr>\n<tr><td></td><td>3</td></tr>');
    });

    it("makes header text bold inside links and beside code, which take in no line break", () => {
        const text = (value: string, styles = {}) => ({ type: "text", text: value, styles });
        const content = [{ type: "link", href: "/p/1", content: [text("а\nб\n")] }, text("в", { code: true })];
        expect(tableHtml([[cell("1"), cell("2")], [header(content), cell("3")]])).toContain(
            '<td><a href="/p/1"><strong>а</strong></a><br><a href="/p/1"><strong>б</strong></a><br><code>в</code></td>',
        );
    });

    it("gives neighbours one tag for the style they share", () => {
        const text = (value: string, styles = {}) => ({ type: "text", text: value, styles });
        const content = [text("а ", { bold: true }), text("б", { bold: true, italic: true }), text(" в", { italic: true })];
        expect(tableHtml([[cell("1"), cell("2")], [header(content), cell("3")]])).toContain("<td><strong>а <em>б в</em></strong></td>");
    });

    it("drops a row that merged cells cover whole, and shortens them", () => {
        const rows = [[cell("x", { rowspan: 2 }), cell("y", { rowspan: 3 })], [], [cell("1")]];
        expect(tableHtml(rows)).toBe('<table>\n<tr><td>x</td><td rowspan="2">y</td></tr>\n<tr><td>1</td></tr>\n</table>');
    });
});

describe("tables Markdown cannot hold", () => {
    it.each([
        ["alone", MERGED],
        ["between paragraphs", `До\n\n${MERGED}\n\nпісля`],
        ["in a collapsible block", `<details>\n<summary>Т</summary>\n\n${MERGED}\n\n</details>`],
        ["twice", `${MERGED}\n\n${MERGED.replace("Шапка", "Друга")}`],
    ])("keep merged cells, a fill, line breaks and inline markup: %s", async (_name, markdown) => {
        expect(await normalizeMarkdown(markdown)).toBe(markdown);
    });

    it("take in no line that follows them in a list", async () => {
        const table = '<table>\n<tr><td colspan="2">x</td></tr>\n<tr><td>1</td><td>2</td></tr>\n</table>';
        const written = await normalizeMarkdown(`* пункт\n\n${table.replace(/^/gm, "  ")}\n\n  * вкладений\n* інший`);
        expect(written).toContain(`* пункт\n\n${table}\n\n* вкладений\n`);
        expect(await normalizeMarkdown(written)).toBe(written);
    });

    it("become pipe tables again when nothing needs HTML", async () => {
        expect(await normalizeMarkdown("<table>\n<tr><th>А</th><th>Б</th></tr>\n<tr><td>1</td><td><b>2</b></td></tr>\n</table>")).toBe(
            "| А          | Б          |\n| ---------- | ---------- |\n| 1          | **2**      |",
        );
    });
});

describe("code that reads the text of a page", () => {
    it("indexes text without the tags, words whole", () => {
        expect(markdownToPlain('кр<span style="color: red">асн</span>ий, <span style="color: red">**термін**</span>.')).toBe("красний, термін.");
        expect(markdownToPlain(MERGED)).toBe("Шапка А Б ж л с к 1 &lt; 2 z");
        expect(plainTags("a <b> </span><u>x</u>")).toBe("a <b> x");
        expect(markdownToPlain("під<u>крес</u>лене")).toBe("підкреслене");
    });

    it("names a section by its text", () => {
        expect(scanDocument('## <span style="color: blue">Доступ</span> до CRM\n\nТекст').headings[0]).toMatchObject({ id: "доступ-до-crm-0", text: "Доступ до CRM" });
    });

    it("checks the links of an HTML table", async () => {
        const id = "00000000-0000-4000-8000-000000000001";
        const warnings = await validateContent(`<table>\n<tr><td colspan="2"><a href="/p/${id}">x</a></td></tr>\n</table>`, async () => new Set());
        expect(warnings).toMatchObject([{ code: "broken_link", line: 2 }]);
    });
});
