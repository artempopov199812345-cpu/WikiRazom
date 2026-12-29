// @vitest-environment jsdom
/** Images, colours and merged cells in the Word export: as they look on the page, and never as raw HTML. */
import { strFromU8, unzipSync } from "fflate";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { wordExport } from "../../web/src/wordExport.js";
import { pngOf } from "./helpers/image-fixtures.js";

const EMU_PER_PIXEL = 9525;

async function documentXml(markdown: string): Promise<string> {
    const blob = await wordExport("Сторінка", markdown);
    const bytes = await new Promise<ArrayBuffer>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result as ArrayBuffer);
        reader.onerror = () => reject(reader.error);
        reader.readAsArrayBuffer(blob);
    });
    return strFromU8(unzipSync(new Uint8Array(bytes))["word/document.xml"]);
}

const widths = (xml: string): number[] => [...xml.matchAll(/<wp:extent cx="(\d+)"/g)].map((match) => Number(match[1]) / EMU_PER_PIXEL);

/** The run of the document that holds the text. */
const run = (xml: string, text: string): string => [...xml.matchAll(/<w:r>.*?<\/w:r>/gs)].map(([match]) => match).find((match) => match.includes(`>${text}<`)) ?? "";

beforeEach(() => {
    const png = new Uint8Array(pngOf(400, 200));
    vi.stubGlobal("fetch", async (url: URL) => ({ ok: true, blob: async () => ({ type: url.pathname.endsWith("webp") ? "image/webp" : "image/png", arrayBuffer: async () => png.buffer }) }));
    vi.stubGlobal("createImageBitmap", async () => ({ width: 400, height: 200, close: () => {} }));
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("wordExport", () => {
    it("underlines text of a paragraph and of a merged table", async () => {
        const xml = await documentXml('Це <u>**важ**ливо</u> й усе\n\n<table>\n<tr><th colspan="2"><u>план</u></th></tr>\n<tr><td>1</td><td>2</td></tr>\n</table>');
        for (const text of ["важ", "ливо", "план"]) expect(run(xml, text)).toContain("<w:u ");
        expect(run(xml, " й усе")).not.toContain("<w:u ");
        expect(xml).not.toContain("&lt;u");
    });

    it("writes a mention as a name, not as a link", async () => {
        const xml = await documentXml("Питання до [@Олена Коваль](/u/u1)");
        expect(run(xml, "@Олена Коваль")).not.toBe("");
        expect(xml).not.toContain("<w:hyperlink");
    });

    it("draws an image at its width, one without a width at its own size, and never enlarges one", async () => {
        const image = (width: number): string => `<img alt="Схема" src="/api/attachments/1" width="${width}">`;
        const xml = await documentXml([image(100), "![Схема](/api/attachments/1)", image(900)].join("\n\n"));
        expect(widths(xml)).toEqual([100, 400, 400]);
        expect(xml).not.toContain("&lt;img");
    });

    it("puts the caption under the image", async () => {
        const xml = await documentXml('<figure><img alt="Схема" src="/api/attachments/1" width="100"><figcaption>Станом на травень</figcaption></figure>');
        expect(widths(xml)).toEqual([100]);
        expect(xml).toContain("Станом на травень");
        expect(xml).not.toContain("figcaption");
    });

    it("keeps the caption of a picture Word cannot hold, next to the link to it", async () => {
        for (const src of ["/api/attachments/webp", "https://img.example.test/a.png"]) {
            const xml = await documentXml(`<figure><img alt="Схема" src="${src}" width="100"><figcaption>Станом на травень</figcaption></figure>`);
            expect(widths(xml)).toEqual([]);
            expect(xml).toContain("w:hyperlink");
            expect(xml).toContain("Схема");
            expect(xml).toContain("Станом на травень");
        }
    });

    it("keeps the colours of text, together with its other styles", async () => {
        const xml = await documentXml('Термін <span style="color: red">завтра о **12:00**</span>, <span style="background-color: yellow">[лінк](https://example.test/)</span>');
        expect(run(xml, "завтра о ")).toContain('<w:color w:val="e03e3e"/>');
        expect(run(xml, "12:00")).toMatch(/<w:b\/>.*<w:color w:val="e03e3e"\/>/);
        expect(run(xml, "Термін ")).not.toContain("w:color");
        expect(run(xml, "лінк")).toContain('w:fill="fbf3db"');
        expect(xml).not.toContain("span");
    });

    it("keeps merged and filled cells, their lines and inline markup", async () => {
        const xml = await documentXml(
            '<table>\n<tr><th colspan="2">Шапка</th></tr>\n<tr><td rowspan="2" style="background-color: green">А<br>Б</td><td><strong>ж</strong> &lt;x&gt; <a href="https://example.test/">лінк</a></td></tr>\n<tr><td><code>код</code></td></tr>\n</table>\n\nпісля',
        );
        expect(xml).toContain('<w:gridSpan w:val="2"/>');
        expect(xml).toContain('<w:vMerge w:val="restart"/>');
        expect(xml).toContain('<w:vMerge w:val="continue"/>');
        expect(xml).toMatch(/<w:tcPr>(?:(?!<\/w:tcPr>).)*w:fill="ddedea"/);
        expect(run(xml, "Шапка")).toContain("<w:b/>");
        expect(run(xml, "ж")).toContain("<w:b/>");
        expect(xml).toMatch(/А<\/w:t>.*<w:br\/>.*Б<\/w:t>/);
        expect(xml).toContain("&lt;x&gt;");
        expect(xml).toContain("w:hyperlink");
        expect(xml).toContain("після");
        expect(xml).not.toContain("&lt;td");
    });
});
