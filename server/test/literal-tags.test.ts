/** Tags written about, not used: "the <u> tag" stays text and styles nothing after it. */
import { expect, it } from "vitest";
import { ServerBlockNoteEditor } from "@blocknote/server-util";
import { readDocument } from "../src/content/literal-tags.js";
import { plainText } from "../src/content/model.js";
import { normalizeMarkdown } from "../src/markdown.js";

const stored: [string, string][] = [
    ["Тег <u> для тексту.\n\nДалі\n\n* пункт\n\n## Розділ", "Тег &lt;u> для тексту.\n\nДалі\n\n* пункт\n\n## Розділ"],
    ["Тег \\<u\\> і \\</u\\>", "Тег &lt;u> і &lt;/u>"],
    ['Колір <span style="color: red"> без кінця', 'Колір &lt;span style="color: red"> без кінця'],
    ["Зайвий </u> тут, а <u>тут</u> так", "Зайвий &lt;/u> тут, а <u>тут</u> так"],
    ["Код `<u>` і <u>підкреслене</u>", "Код `<u>` і <u>підкреслене</u>"],
    ["```html\n<u>\n```\n\nДалі", "```html\n<u>\n```\n\nДалі"],
];

it("stores a tag without a counterpart as text, the same on every save", async () => {
    for (const [text, expected] of stored) {
        const once = await normalizeMarkdown(text);
        expect(once).toBe(expected);
        expect(await normalizeMarkdown(once)).toBe(once);
    }
});

it("takes for code only what a run of backticks of the same length closes", () => {
    let read = "";
    readDocument("Одна ``дві <u> одна` кінець", (text) => ((read = text), []));
    expect(read).toBe("Одна ``дві &lt;u> одна` кінець");
});

it("shows it in the editor as it was typed", () => {
    const { editor } = ServerBlockNoteEditor.create();
    const [block] = readDocument("Тег &lt;u> і **&lt;/u>**", (text) => editor.tryParseMarkdownToBlocks(text));
    expect(plainText(block.content)).toBe("Тег <u> і </u>");
});

it("reads a text full of tags in linear time", () => {
    const started = performance.now();
    for (const text of ["<u ".repeat(10_000), "<u>".repeat(10_000), "`<u>".repeat(8_000), `Рядок ${"`".repeat(40_000)}<u>`]) readDocument(text, () => []);
    expect(performance.now() - started).toBeLessThan(3000);
});
