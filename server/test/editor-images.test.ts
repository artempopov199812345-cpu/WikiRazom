/** Images with a width: the stored form, the round trip through BlockNote, and the text search reads. */
import { ServerBlockNoteEditor } from "@blocknote/server-util";
import { describe, expect, it } from "vitest";
import type { CoreBlock } from "../../web/src/editor/markdown-core.js";
import { fromMarkdown, toMarkdown } from "../../web/src/editor/markdown.js";
import { pixelSize } from "../src/attachments.js";
import { imageTag, plainImages, readImageTag } from "../src/content/images.js";
import { normalizeMarkdown } from "../src/markdown.js";
import { markdownToPlain } from "../src/search/text.js";
import { jpegOf, pngOf } from "./helpers/image-fixtures.js";

const SIZED = '<img alt="Схема" src="/api/attachments/1" width="300">';
const CAPTIONED = '<figure><img alt="Схема" src="/api/attachments/1" width="300"><figcaption>Станом на травень</figcaption></figure>';

describe("imageTag", () => {
    it("writes the tag, with a figure around it for a caption, and reads both back", () => {
        const image = { url: "/api/attachments/1", alt: "Схема", width: 300 };
        expect(imageTag(image)).toBe(SIZED);
        expect(imageTag({ ...image, caption: "Станом на травень" })).toBe(CAPTIONED);
        expect(readImageTag(SIZED)).toEqual(image);
        expect(readImageTag(CAPTIONED)).toEqual({ ...image, caption: "Станом на травень" });
        expect(readImageTag("<p>текст</p>")).toBeUndefined();
    });

    it("keeps markup characters of the text inside the attributes", async () => {
        const image = { url: "/u?a=1&b=2", alt: 'A & "B" <c> &amp;', width: 40.6, caption: "x < y &amp; z" };
        const html = imageTag(image);
        expect(html).toContain('alt="A &amp; &quot;B&quot; &lt;c&gt; &amp;amp;" src="/u?a=1&amp;b=2" width="41"');
        expect(readImageTag(html)).toEqual({ ...image, width: 41 });
        expect(await normalizeMarkdown(html)).toBe(html);
    });
});

describe("the server's normalization", () => {
    it("keeps the width of an image wherever a block can stand", async () => {
        const page = ["Вступ", SIZED, "* пункт", CAPTIONED, "![без розміру](/api/attachments/2)", "<details>\n<summary>Згортка</summary>\n\n" + SIZED + "\n\n</details>", "Кінець"].join("\n\n");
        expect(await normalizeMarkdown(page)).toBe(page);
    });

    it("lifts a sized image out of a list item, as it does one without a size", async () => {
        const written = await normalizeMarkdown(`* пункт\n\n  ${SIZED}\n* ще`);
        expect(written).toBe(`* пункт\n\n${SIZED}\n\n* ще`);
        expect(await normalizeMarkdown(written)).toBe(written);
    });

    it("leaves the tag inside fenced code as text", async () => {
        const code = `\`\`\`html\n${SIZED}\n\`\`\``;
        expect(await normalizeMarkdown(code)).toBe(code);
    });
});

describe("the editor", () => {
    const editor = ServerBlockNoteEditor.create();
    const save = (blocks: CoreBlock[]) => editor._withJSDOM(async () => toMarkdown(editor.editor, blocks));
    const load = (markdown: string) => editor._withJSDOM(async () => fromMarkdown(editor.editor, markdown) as unknown as CoreBlock[]);
    const image = (props: Record<string, unknown>): CoreBlock => ({ type: "image", props: { url: "/api/attachments/1", name: "Схема", ...props } });

    it("saves the width a person sets and opens the image at it", async () => {
        const saved = await save([image({ previewWidth: 300 })]);
        expect(saved.trim()).toBe(SIZED);
        expect(await load(saved)).toMatchObject([{ type: "image", props: { url: "/api/attachments/1", name: "Схема", previewWidth: 300 } }]);
    });

    it("saves an opened page as it was, with and without widths", async () => {
        const page = [SIZED, "![Інша](/api/attachments/2)", CAPTIONED].join("\n\n");
        expect((await save(await load(page))).trim()).toBe(page);
    });

    it("writes an image without a width or a preview in the Markdown form", async () => {
        expect((await save([image({})])).trim()).toBe("![Схема](/api/attachments/1)");
        expect((await save([image({ previewWidth: 300, showPreview: false })])).trim()).toBe("[Схема](/api/attachments/1)");
    });
});

describe("text of a page", () => {
    it("indexes the alternative text and the caption, not the tag", () => {
        expect(markdownToPlain(`До\n\n${SIZED}\n\nпісля`)).toBe("До Схема після");
        expect(markdownToPlain(CAPTIONED)).toBe("Схема Станом на травень");
    });

    it("turns tags into the Markdown form, brackets escaped", () => {
        expect(plainImages(`a\n\n${imageTag({ url: "/u", alt: "[x]", width: 5 })}`)).toBe("a\n\n![\\[x\\]](/u)");
    });
});

describe("pixelSize", () => {
    it("reads the size of a picture as it is shown", () => {
        expect(pixelSize(pngOf(640, 480))).toEqual({ width: 640, height: 480 });
        expect(pixelSize(jpegOf(4000, 3000, 1))).toEqual({ width: 4000, height: 3000 });
        expect(pixelSize(jpegOf(4000, 3000, 6))).toEqual({ width: 3000, height: 4000 });
    });

    it("gives nothing for a file whose header does not tell", () => {
        expect(pixelSize(Buffer.from("не картинка"))).toBeUndefined();
        expect(pixelSize(pngOf(640, 480).subarray(0, 12))).toBeUndefined();
    });
});
