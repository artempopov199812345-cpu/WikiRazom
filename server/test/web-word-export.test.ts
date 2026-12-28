// @vitest-environment jsdom
/** Images in the Word export: at the width they have on the page, with their caption, and never as raw HTML. */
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

beforeEach(() => {
    const png = new Uint8Array(pngOf(400, 200));
    vi.stubGlobal("fetch", async (url: URL) => ({ ok: true, blob: async () => ({ type: url.pathname.endsWith("webp") ? "image/webp" : "image/png", arrayBuffer: async () => png.buffer }) }));
    vi.stubGlobal("createImageBitmap", async () => ({ width: 400, height: 200, close: () => {} }));
});

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("wordExport", () => {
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
});
