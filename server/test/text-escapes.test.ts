/** Text that looks like Markdown stays text: a formula, a file path, a number at the start of a line. */
import { ServerBlockNoteEditor } from "@blocknote/server-util";
import { expect, it } from "vitest";
import { writeDocument } from "../src/content/document.js";
import { readDocument } from "../src/content/literal-tags.js";
import { normalizeMarkdown } from "../src/markdown.js";
import { escapedText } from "../src/content/text-escapes.js";
import { markdownToPlain } from "../src/search/text.js";
import { scanDocument } from "../src/content/markdown-scan.js";

type Block = Parameters<ServerBlockNoteEditor["blocksToMarkdownLossy"]>[0][number];
type Styles = Record<string, boolean>;
type Run = [string, Styles?] | { link: string; text: string };

const server = ServerBlockNoteEditor.create();

const content = (runs: readonly Run[]) =>
    runs.map((run) => ("link" in run ? { type: "link", href: run.link, content: [{ type: "text", text: run.text, styles: {} }] } : { type: "text", text: run[0], styles: run[1] ?? {} }));

/** What the editor writes for a block, saved once more as the server does. */
async function stored(type: string, runs: readonly Run[]): Promise<string> {
    const blocks = [{ type, props: type === "heading" ? { level: 2 } : {}, content: content(runs), children: [] }] as unknown as Block[];
    return normalizeMarkdown(await server._withJSDOM(async () => writeDocument(blocks as unknown as Parameters<typeof writeDocument>[0], (run) => server.editor.blocksToMarkdownLossy(run as unknown as Block[]))));
}

/** The block the stored text opens as: its type and its runs. */
function opened(markdown: string): { type: string; runs: Run[] } {
    const [block, ...rest] = readDocument(markdown, (text) => server.editor.tryParseMarkdownToBlocks(text)) as unknown as { type: string; content: { type: string; text?: string; href?: string; styles?: Styles; content?: { text: string }[] }[] }[];
    expect(rest).toEqual([]);
    // The parser starts the line after a break with a space, escaped or not; a line of "=" keeps an invisible guard.
    const text = (node: { text?: string }) => node.text!.replace(/\n /g, "\n").replace(/\u200b(?==)/g, "");
    const runs = block.content.map((node): Run => (node.type === "link" ? { link: node.href!, text: node.content!.map((part) => part.text).join("") } : [text(node), ...(Object.keys(node.styles ?? {}).length ? [node.styles!] : [])] as Run));
    return { type: block.type, runs };
}

const texts = [
    "Оклад = 600*18*12/365 = 355,07 грн.",
    "Сума = 14*328,77",
    "2 * 3 * 4",
    "*не курсив* і зірка* тут",
    "_x_ y та __init__ і snake_case, але слово_слово",
    "`код` і ``ще``",
    "~~ні~~ і ~5",
    "[x](y) та [1] і ![картинка](a.png)",
    "1. перше",
    "2) друге",
    "# не заголовок",
    "- ні",
    "+ ні",
    "* ні",
    "> не цитата",
    "---",
    "| не | таблиця |",
    "Підсумок\n=====",
    "Рахунок\n==",
    "C:\\new\\*.txt і кінець\\",
    "a < b > c & d",
    "Увага!",
];

it("keeps typed text as text, the same on every save", async () => {
    for (const text of texts) {
        const markdown = await stored("paragraph", [[text]]);
        expect(opened(markdown), markdown).toEqual({ type: "paragraph", runs: [[text]] });
        expect(await normalizeMarkdown(markdown)).toBe(markdown);
    }
});

it("escapes no more than the parser needs", async () => {
    expect(await stored("paragraph", [["2 * 3 і snake_case, 10-5, ~5 і Увага! [1] (так)"]])).toBe("2 * 3 і snake_case, 10-5, ~5 і Увага! \\[1] (так)");
    expect(await stored("heading", [["1. Загальні положення"]])).toBe("## 1. Загальні положення");
    expect(await stored("paragraph", [["====="]])).toBe("=====");
});

it("keeps marks next to emphasis, links and line breaks", async () => {
    const cases: Run[][] = [
        [["Оклад = 10000*12/365 = 328 грн.", { italic: true }]],
        [["600*", { bold: true }], ["*12"]],
        [["зірка "], ["*", { italic: true }], [" тут"]],
        [["Див. ["], { link: "https://example.com/a", text: "сторінку" }, ["]"]],
        [["Увага!"], { link: "https://example.com/b", text: "посилання" }],
        [["["], ["жирний", { bold: true }], ["](https://example.com/d)"]],
        [{ link: "https://example.com/c", text: "a]b [c" }],
        [["кінець\\"], ["далі", { bold: true }]],
        [["рядок\n1. не список\n- і не пункт"]],
        [["тильда~"], ["закреслене", { strike: true }]],
    ];
    for (const runs of cases) {
        const markdown = await stored("paragraph", runs);
        expect(opened(markdown), markdown).toEqual({ type: "paragraph", runs });
        expect(await normalizeMarkdown(markdown)).toBe(markdown);
    }
});

it("keeps a heading whole: a closing hash and marks in it stay text", async () => {
    for (const text of ["Тема #", "C# і F#", "2*3", "Розділ_1"]) {
        const markdown = await stored("heading", [[text]]);
        expect(opened(markdown).runs, markdown).toEqual([[text]]);
        expect(scanDocument(markdown).headings.map((h) => h.text)).toEqual([text]);
    }
});

it("keeps the marker of a callout and escapes its text", async () => {
    expect(await stored("quote", [["[!NOTE]\nОклад = 600*18*12"]])).toBe("> [!NOTE]\n> Оклад = 600\\*18\\*12");
});

it("leaves code as it is", async () => {
    expect(await stored("paragraph", [["a*b_c", { code: true }]])).toBe("`a*b_c`");
});

it("reads the words of an escaped text without the backslashes", () => {
    expect(markdownToPlain("Оклад = 600\\*18\\*12/365 і \\_x\\_ та \\# тег")).toBe("Оклад = 600*18*12/365 і _x_ та # тег");
    expect(markdownToPlain("*курсив* і **жирний** \\\\")).toBe("курсив і жирний \\");
    expect(markdownToPlain("Підсумок\\\n\u200b=====")).not.toContain("\u200b");
    // Characters of the private-use range the reading borrows stay what they were.
    const own = "\ue000 \ue001\ue02a \ue07f\ue000\ue000";
    expect(markdownToPlain(`${own} і \\* та *курсив*`)).toBe(`${own} і * та курсив`);
    expect(markdownToPlain(`\ue000\\*`)).toBe("\ue000*");
    expect(markdownToPlain("Шлях `C:\\new\\*.txt` і\n\n```\na\\*b\n```\n\nдалі \\*")).toBe("Шлях C:\\new\\.txt і a\\b далі *");
});

it("escapes a text in linear time", () => {
    const started = performance.now();
    const run = (text: string, startsLine = true) => escapedText([{ type: "text", text, styles: {} }], { startsLine });
    for (const text of ["[".repeat(1_000_000), `|${"a|".repeat(50_000)}b`, "a\n".repeat(100_000), "_*`~!".repeat(40_000)]) run(text);
    run(`${"# ".repeat(50_000)}#`, false);
    escapedText(Array.from({ length: 100_000 }, () => ({ type: "text", text: "[", styles: { bold: true } })), { startsLine: true });
    expect(performance.now() - started).toBeLessThan(3000);
});

it("reads the words of an escaped text in linear time", () => {
    const started = performance.now();
    for (const text of ["\\*".repeat(50_000), "`\\*".repeat(30_000), "```\n\\*".repeat(20_000)]) markdownToPlain(text);
    expect(performance.now() - started).toBeLessThan(3000);
});
