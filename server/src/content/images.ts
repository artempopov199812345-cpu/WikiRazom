/**
 * Images with a width. Markdown has no place for a size, so an image that was given one is stored as the tag GitHub
 * reads, on a line of its own:
 *
 *   <img alt="Scheme" src="/api/attachments/1" width="300">
 *   <figure><img alt="Scheme" src="/api/attachments/1" width="300"><figcaption>Caption</figcaption></figure>
 *
 * BlockNote reads the width of this form but does not write one, so the editor and the server's normalizer serialize
 * through withImageWidths. An image without a width stays ![alt](address). Pure: the browser bundle uses it as well.
 */
import type { MarkdownBlock } from "./collapsible.js";
import { escapeAttribute, escapeText, oneLine, unescapeHtml } from "./html.js";

export interface ImageTag {
    url: string;
    alt: string;
    /** Width in pixels; the height follows from the picture. */
    width?: number;
    caption?: string;
}

export function imageTag({ url, alt, width, caption }: ImageTag): string {
    const size = width ? ` width="${Math.round(width)}"` : "";
    const tag = `<img alt="${escapeAttribute(oneLine(alt))}" src="${escapeAttribute(url)}"${size}>`;
    return caption ? `<figure>${tag}<figcaption>${escapeText(oneLine(caption))}</figcaption></figure>` : tag;
}

const IMAGE_TAGS = /<img alt="[^"]*" src="[^"]*"(?: width="\d+")?>/g;
const PARTS = /<img alt="([^"]*)" src="([^"]*)"(?: width="(\d+)")?>(?:<figcaption>([^<]*)<\/figcaption>)?/;

/** The image a piece of HTML holds in the form above, or undefined. */
export function readImageTag(html: string): ImageTag | undefined {
    const match = PARTS.exec(html);
    if (!match) return undefined;
    const [, alt, url, width, caption] = match;
    return { url: unescapeHtml(url), alt: unescapeHtml(alt), ...(width ? { width: Number(width) } : {}), ...(caption ? { caption: unescapeHtml(caption) } : {}) };
}

/** Image tags as ![alt](address), for code that reads the text of a page and does not show it. */
export function plainImages(markdown: string): string {
    return markdown.replace(IMAGE_TAGS, (tag) => {
        const { alt, url } = readImageTag(tag)!;
        return `![${alt.replace(/[\\[\]]/g, "\\$&")}](${url})`;
    });
}

const PLACEHOLDER = "WRZSIZEDIMAGE";
const PLACEHOLDERS = new RegExp(String.raw`!\[${PLACEHOLDER}(\d+)\]\(${PLACEHOLDER}\1\)`, "g");

/**
 * A serializer that keeps image widths: `serialize` gets a placeholder in place of each sized image, and the image's own
 * form goes back into the text it returns. A document without sized images passes through unchanged.
 */
export function withImageWidths<T extends MarkdownBlock>(serialize: (blocks: T[]) => string): (blocks: T[]) => string {
    return (blocks) => {
        const images: string[] = [];
        const masked = blocks.map((block) => maskSizedImages(block, images));
        return images.length === 0 ? serialize(blocks) : serialize(masked).replace(PLACEHOLDERS, (placeholder, index) => images[Number(index)] ?? placeholder);
    };
}

function maskSizedImages<T extends MarkdownBlock>(block: T, images: string[]): T {
    const masked = block.children ? { ...block, children: block.children.map((child) => maskSizedImages(child, images)) } : block;
    const { url, name, caption, previewWidth, showPreview } = block.props ?? {};
    // Without a preview the block is a link to the file and has no size.
    if (block.type !== "image" || !url || typeof previewWidth !== "number" || !(previewWidth >= 1) || showPreview === false) return masked;
    const placeholder = `${PLACEHOLDER}${images.length}`;
    images.push(imageTag({ url: String(url), alt: String(name ?? ""), width: previewWidth, caption: String(caption ?? "") }));
    return { ...masked, props: { ...block.props, url: placeholder, name: placeholder, caption: "" } };
}
