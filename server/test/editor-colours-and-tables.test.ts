/** The editor saves colours, merged cells, fills and line breaks in cells, and opens them as they were. */
import { ServerBlockNoteEditor } from "@blocknote/server-util";
import { describe, expect, it } from "vitest";
import type { CoreBlock } from "../../web/src/editor/markdown-core.js";
import { fromMarkdown, toMarkdown } from "../../web/src/editor/markdown.js";
import { normalizeMarkdown } from "../src/markdown.js";

const editor = ServerBlockNoteEditor.create();
const save = async (blocks: CoreBlock[]) => (await editor._withJSDOM(async () => toMarkdown(editor.editor, blocks))).trim();
const load = (markdown: string) => editor._withJSDOM(async () => fromMarkdown(editor.editor, markdown) as unknown as CoreBlock[]);
const text = (value: string, styles: Record<string, unknown> = {}) => ({ type: "text", text: value, styles });
const paragraph = (...content: unknown[]): CoreBlock => ({ type: "paragraph", content });
const cell = (content: unknown, props: Record<string, unknown> = {}) => ({ type: "tableCell", content, props });
const table = (rows: unknown[][], more = {}): CoreBlock => ({ type: "table", content: { type: "tableContent", headerRows: 1, rows: rows.map((cells) => ({ cells })), ...more } });

describe("underline and emphasis in the editor", () => {
    it("is saved with the underline and opened with it, inside a colour and around a link", async () => {
        const underline = { underline: true };
        const saved = await save([
            paragraph(text("Це "), text("важ", { ...underline, bold: true }), text("ливо", underline), text(" і "), text("червоне", { ...underline, textColor: "red" }), text(" теж", { textColor: "red" })),
            { type: "heading", props: { level: 2 }, content: [{ type: "link", href: "/p/1", content: [text("лінк", underline), text(" далі")] }] },
        ]);
        expect(saved).toBe('Це <u>**важ**ливо</u> і <span style="color: red"><u>червоне</u> теж</span>\n\n## <u>[лінк](/p/1)</u>[ далі](/p/1)');
        expect(await normalizeMarkdown(saved)).toBe(saved);
        expect((await load(saved))[0].content).toEqual([
            text("Це "),
            text("важ", { bold: true, underline: true }),
            text("ливо", underline),
            text(" і "),
            text("червоне", { ...underline, textColor: "red" }),
            text(" теж", { textColor: "red" }),
        ]);
    });

    it("underlines each line of its own, and leaves inline code out", async () => {
        const saved = await save([paragraph(text("один\nдва", { underline: true }), text("код", { underline: true, code: true }))]);
        expect(saved).toBe("<u>один</u>\\\n<u>два</u>`код`");
        expect(await normalizeMarkdown(saved)).toBe("<u>один</u>\\\n<u>два</u>`код`");
    });

    it("keeps the underline in a table with pipes and in one stored as HTML", async () => {
        const styled = [text("план", { underline: true })];
        const pipes = await save([table([[cell(styled)], [cell("1")]])]);
        expect(pipes).toContain("| <u>план</u> |");
        expect(await normalizeMarkdown(pipes)).toBe(pipes);
        const html = await save([table([[cell(styled, { colspan: 2 })], [cell("1"), cell("2")]])]);
        expect(html).toContain('<th colspan="2"><u>план</u></th>');
        expect(await normalizeMarkdown(html)).toBe(html);
    });

    it.each(["bold", "italic", "strike"])("puts the spaces at the edges of %s text outside its marks", async (style) => {
        const mark = { bold: "**", italic: "*", strike: "~~" }[style];
        const saved = await save([paragraph(text("Термін"), text(" завтра ", { [style]: true }), text("о 12"))]);
        expect(saved).toBe(`Термін ${mark}завтра${mark} о 12`);
        expect(await normalizeMarkdown(saved)).toBe(saved);
    });

    it("does not turn a paragraph that starts with emphasised spaces into code", async () => {
        const saved = await save([paragraph(text("Термін")), paragraph(text("     завтра", { bold: true }))]);
        expect(saved).toBe("Термін\n\n**завтра**");
    });
});

describe("coloured text in the editor", () => {
    it("is saved with its colours and opened with them", async () => {
        const saved = await save([paragraph(text("Термін "), text("завтра", { textColor: "red", bold: true }), text(" о 12", { textColor: "red" }), text("!", { backgroundColor: "yellow" }))]);
        expect(saved).toBe('Термін <span style="color: red">**завтра** о 12</span><span style="background-color: yellow">!</span>');
        expect(await normalizeMarkdown(saved)).toBe(saved);
        expect((await load(saved))[0].content).toEqual([
            text("Термін "),
            text("завтра", { bold: true, textColor: "red" }),
            text(" о 12", { textColor: "red" }),
            text("!", { backgroundColor: "yellow" }),
        ]);
    });

    it("takes the colour of a whole block, nested items included, and leaves code alone", async () => {
        const saved = await save([
            {
                type: "bulletListItem",
                props: { textColor: "red", backgroundColor: "default" },
                content: [text("пункт "), { type: "link", href: "/p/1", content: [text("лінк")] }],
                children: [{ type: "bulletListItem", props: {}, content: [text("свій", { textColor: "blue" }), text(" колір")] }],
            },
            { type: "codeBlock", props: { language: "ts", textColor: "red" }, content: "const a = 1;" },
        ]);
        expect(saved).toBe(
            '* <span style="color: red">пункт [лінк](/p/1)</span>\n  * <span style="color: blue">свій</span><span style="color: red"> колір</span>\n\n```ts\nconst a = 1;\n```',
        );
    });

    it("leaves inline code without the colour of its block, since the editor would drop it", async () => {
        const saved = await save([{ type: "paragraph", props: { textColor: "red" }, content: [text("a "), text("код", { code: true }), text(" b")] }]);
        expect(saved).toBe('<span style="color: red">a </span>`код`<span style="color: red"> b</span>');
        expect(await normalizeMarkdown(saved)).toBe(saved);
    });

    it("keeps the colour of a block on the blocks that Markdown cannot nest in it", async () => {
        const blocks: CoreBlock[] = [{ type: "paragraph", props: { textColor: "red" }, content: [text("зовні")], children: [paragraph(text("всередині"))] }];
        expect(await save(blocks)).toBe('<span style="color: red">зовні</span>\n\n<span style="color: red">всередині</span>');
    });

    it("keeps the emphasis around a word coloured inside it", async () => {
        const saved = await save([paragraph(text("Термін ", { bold: true }), text("завтра", { bold: true, textColor: "red" }), text(" о 12", { bold: true }))]);
        expect(saved).toBe('**Термін** <span style="color: red">**завтра**</span> **о 12**');
        expect(await normalizeMarkdown(saved)).toBe(saved);
    });

    it("keeps one link when its text has one colour, and makes a link for each colour otherwise", async () => {
        const link = (...content: unknown[]) => paragraph({ type: "link", href: "/p/1", content });
        expect(await save([link(text("лінк", { textColor: "red" }))])).toBe('<span style="color: red">[лінк](/p/1)</span>');
        expect(await save([link(text("лі", { textColor: "red" }), text("нк"))])).toBe('<span style="color: red">[лі](/p/1)</span>[нк](/p/1)');
    });

    it("keeps colours in a callout and in the title of a collapsible block", async () => {
        const blocks: CoreBlock[] = [
            { type: "callout", props: { type: "warning" }, content: [text("Увага", { textColor: "red" }), text(", текст")] },
            { type: "toggleListItem", props: { textColor: "blue" }, content: [text("Заголовок")], children: [paragraph(text("тіло"))] },
        ];
        const saved = await save(blocks);
        expect(saved).toBe(
            '> [!WARNING]\n> <span style="color: red">Увага</span>, текст\n\n<details>\n<summary><span style="color: blue">Заголовок</span></summary>\n\n<span style="color: blue">тіло</span>\n\n</details>',
        );
        expect((await load(saved))[0]).toMatchObject({ type: "callout", props: { type: "warning" }, content: [text("Увага", { textColor: "red" }), text(", текст")] });
    });
});

describe("tables in the editor", () => {
    it("are saved with merged and filled cells and opened with them", async () => {
        const saved = await save([
            table([[cell("План", { colspan: 2, rowspan: 1 })], [cell([text("Травень\nчервень")], { rowspan: 2 }), cell([text("Готово", { bold: true })], { backgroundColor: "green" })], [cell("Далі")]]),
        ]);
        expect(saved).toBe(
            '<table>\n<tr><th colspan="2">План</th></tr>\n<tr><td rowspan="2">Травень<br>червень</td><td style="background-color: green"><strong>Готово</strong></td></tr>\n<tr><td>Далі</td></tr>\n</table>',
        );
        expect(await normalizeMarkdown(saved)).toBe(saved);
        const opened = await load(saved);
        expect(opened).toMatchObject([
            {
                type: "table",
                content: {
                    headerRows: 1,
                    rows: [
                        { cells: [{ props: { colspan: 2 } }] },
                        { cells: [{ content: [text("Травень\nчервень")], props: { rowspan: 2 } }, { content: [text("Готово", { bold: true })], props: { backgroundColor: "green" } }] },
                        { cells: [{ content: [text("Далі")] }] },
                    ],
                },
            },
        ]);
        expect(await save(opened)).toBe(saved);
    });

    it("keep a line break inside a cell, which would split the row of a pipe table", async () => {
        const saved = await save([table([["А", "Б"], ["раз\nдва", "x"]])]);
        expect(saved).toBe("<table>\n<tr><th>А</th><th>Б</th></tr>\n<tr><td>раз<br>два</td><td>x</td></tr>\n</table>");
        expect((await load(saved))[0].content).toMatchObject({ rows: [{}, { cells: [{ content: [text("раз\nдва")] }, {}] }] });
    });

    it("stay Markdown without them, a coloured text and a break at the edge of a cell included", async () => {
        const saved = await save([table([["А", "Б"], [cell([text("x", { textColor: "red" })], { textColor: "blue" }), cell("y\n", { textColor: "green", colspan: 1, backgroundColor: "default" })]])]);
        expect(saved).toBe(
            [
                "| А                                 | Б                                   |",
                "| --------------------------------- | ----------------------------------- |",
                '| <span style="color: red">x</span> | <span style="color: green">y</span> |',
            ].join("\n"),
        );
    });

    it("keep data cells apart from headers when merging leaves a row with its header cell alone", async () => {
        const saved = await save([
            table([[cell("А"), cell("Б")], [cell("1"), cell("дані", { rowspan: 2 })], [cell("2")]], { headerRows: 2, headerCols: 1 }),
        ]);
        expect(saved).toBe(
            '<table>\n<tr><th>А</th><th>Б</th></tr>\n<tr><td><strong>1</strong></td><td rowspan="2">дані</td></tr>\n<tr><td><strong>2</strong></td></tr>\n</table>',
        );
        expect(await normalizeMarkdown(saved)).toBe(saved);
        expect(await save(await load(saved))).toBe(saved);
    });

    it("keep two header rows when the first is one merged cell and the first column is a header", async () => {
        const saved = await save([table([[cell("План", { colspan: 2 })], [cell("А"), cell("Б")], [cell("1"), cell("2")]], { headerRows: 2, headerCols: 1 })]);
        expect(saved).toBe('<table>\n<tr><th colspan="2">План</th></tr>\n<tr><th>А</th><th>Б</th></tr>\n<tr><th>1</th><td>2</td></tr>\n</table>');
        expect(await normalizeMarkdown(saved)).toBe(saved);
    });

    it("drop a header column that a row of one header cell would turn into header rows", async () => {
        const saved = await save([table([[cell("а"), cell("1")], [cell("розділ", { colspan: 2 })], [cell("б"), cell("2")]], { headerRows: undefined, headerCols: 1 })]);
        expect(saved).not.toContain("<th");
        expect(saved).toContain('<td colspan="2"><strong>розділ</strong></td>');
        expect(await normalizeMarkdown(saved)).toBe(saved);
    });
});
