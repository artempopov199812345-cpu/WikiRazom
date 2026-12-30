/**
 * Confluence storage format (XHTML with ac: and ri: elements) to WikiRazom Markdown.
 *
 * Pure: page, attachment and user references are resolved through the context, so every import source and the dry run
 * share it. The result is close to the editor's canonical form; the services layer normalizes it on save. What cannot be
 * carried over is never dropped silently: it becomes a warning, and an unknown macro also leaves a visible note.
 */
import { checklistBlock, codeFence, tableBlock } from "../../content/blocks.js";
import { backgroundColor, COLOR_END, type Colors, colorTag, cssColors, hasColor, type PaletteColor } from "../../content/colors.js";
import { type ImageTag, imageTag } from "../../content/images.js";
import { UNDERLINE, UNDERLINE_END } from "../../content/inline-tags.js";
import { personHref } from "../../content/mentions.js";
import { tableHtml } from "../../content/tables.js";
import { cellContent } from "./cells.js";
import type { ImportLabels } from "./labels.js";
import { defaultMacros, macroCall, type MacroOutput, type MacroRegistry } from "./macros.js";
import { childElements, firstChild, isElement, parseStorage, textOf, type XmlElement, type XmlNode } from "./xml.js";

export interface PageRef {
    title: string;
    spaceKey?: string;
}

export interface AttachmentRef {
    fileName: string;
    /** The page that holds the file, when it is not the page being converted. */
    page?: PageRef;
}

export interface UserRef {
    userKey?: string;
    username?: string;
    accountId?: string;
}

export interface PixelSize {
    width: number;
    height: number;
}

export interface StorageContext {
    /** WikiRazom address of an imported page (/p/<id>), or undefined when the page is not part of the import. */
    pageHref(ref: PageRef): string | undefined;
    /** Address of a page in Confluence, for links to pages that are not imported. */
    sourcePageHref(ref: PageRef): string | undefined;
    attachmentHref(ref: AttachmentRef): string | undefined;
    /** Pixel size of an attached image, for one that was given a height and no width (imagesSizedByHeight). */
    imageSize?(ref: AttachmentRef): PixelSize | undefined;
    /** Markdown alone, for a text that is shown without HTML (a comment): no colours, image widths or merged cells. */
    withoutHtml?: boolean;
    userName(ref: UserRef): string | undefined;
    /** WikiRazom account of a mentioned person; without one their name stays as text. */
    userId?(ref: UserRef): string | undefined;
    /** Attachments of the page being converted, for the "attachments" macro. */
    attachments: readonly { fileName: string; href: string }[];
    /** Address of the page being converted in Confluence. */
    sourceUrl: string;
    labels: ImportLabels;
    macros?: MacroRegistry;
}

export type WarningCode =
    | "macro-unsupported"
    | "macro-dropped"
    | "link-unresolved"
    | "attachment-missing"
    | "user-unknown"
    | "table-flattened"
    | "image-moved"
    // Set by the importer, not the converter: a label longer than a tag allows, a home page the space could not pin,
    // an old file version that could not be removed, a restriction list Confluence cut short.
    | "label-dropped"
    | "home-not-pinned"
    | "file-not-removed"
    | "restriction-truncated"
    | "comment-skipped"
    | "grant-not-in-confluence";

export interface ImportWarning {
    code: WarningCode;
    detail?: string;
}

export interface ConvertedPage {
    markdown: string;
    warnings: ImportWarning[];
}

/**
 * What a macro converter can use: rendering of nested content, references, escaping and the warning sink. Images in the
 * rendered content are marks (see MARK) until the page is complete.
 */
export interface StorageRenderer {
    readonly ctx: StorageContext;
    /** True inside a table cell, which holds lines of text and no blocks. */
    readonly inCell: boolean;
    blocks(nodes: readonly XmlNode[]): string;
    inline(nodes: readonly XmlNode[]): string;
    /** Plain text escaped for running Markdown text. */
    text(value: string): string;
    link(label: string, href: string): string;
    /** Markdown in a colour of the wiki's palette. */
    colored(markdown: string, colors: Colors): string;
    /** A ri:page, ri:blog-post, ri:attachment, ri:user or ri:url reference as Markdown, with `label` as the text if given. */
    reference(ref: XmlElement, label?: string): string;
    warn(code: WarningCode, detail?: string): void;
}

export function storageToMarkdown(storage: string, ctx: StorageContext): ConvertedPage {
    const renderer = new Renderer(ctx);
    const markdown = renderer.withImages(renderer.blocks(parseStorage(storage)));
    return { markdown, warnings: renderer.warnings };
}

/**
 * Attached images whose size in Confluence is a height alone, as its editor often stores it. The wiki keeps a width, so
 * converting them needs the pixel size of the file.
 */
export function imagesSizedByHeight(storage: string): AttachmentRef[] {
    if (!storage.includes("ac:height")) return [];
    const found: AttachmentRef[] = [];
    const visit = (nodes: readonly XmlNode[]): void => {
        for (const node of nodes) {
            if (!isElement(node)) continue;
            const file = node.name === "ac:image" ? firstChild(node, "ri:attachment") : undefined;
            if (file && !pixels(node.attrs["ac:width"]) && pixels(node.attrs["ac:height"])) found.push(attachmentRef(file));
            visit(node.children);
        }
    };
    visit(parseStorage(storage));
    return found;
}

const MACROS = new Set(["ac:structured-macro", "ac:macro"]);
const CONTAINERS = new Set(["p", "div", "section", "article", "center", "ac:layout", "ac:layout-section", "ac:layout-cell"]);
const HEADING = /^h([1-6])$/;
// The page title is shown above the text, so a Confluence h1 becomes "##" and every level moves down by one.
const HEADING_SHIFT = 1;

const EMOTICONS: Readonly<Record<string, string>> = {
    smile: "🙂", sad: "🙁", cheeky: "😛", laugh: "😄", wink: "😉", "thumbs-up": "👍", "thumbs-down": "👎",
    information: "ℹ️", tick: "✅", cross: "❌", warning: "⚠️", plus: "➕", minus: "➖", question: "❓",
    "light-on": "💡", "light-off": "💡", "yellow-star": "⭐", "red-star": "⭐", "green-star": "⭐", "blue-star": "⭐",
    heart: "❤️", "broken-heart": "💔",
};

const HARD_BREAK = "\\\n";

/**
 * The editor keeps an image only as a block of its own, so images are lifted out of the paragraphs, links, headings, table
 * cells and quotes they sit in. Until then an image is its number between two marks. XML does not allow this character,
 * so no text of a page, a code sample included, is taken for an image.
 */
const MARK = "\u0001";
const IMAGE = `${MARK}\\d+${MARK}`;
const IMAGES = new RegExp(IMAGE, "g");
const IMAGE_PARTS = new RegExp(`(${IMAGE})`);
const ONE_IMAGE = new RegExp(`^${IMAGE}$`);
const ONE_LINK = /^\[(?:\\.|[^\]\\])*\]\([^\s)]*\)$/;
const MAX_COLSPAN = 1000;

/** Blocks of an element, or running text that joins the paragraph around it; undefined for plain inline elements. */
type Rendered = { blocks: string[] } | { inline: string } | undefined;

class Renderer implements StorageRenderer {
    readonly warnings: ImportWarning[] = [];
    inCell = false;
    private readonly images: ImageTag[] = [];
    private readonly macros: MacroRegistry;

    constructor(readonly ctx: StorageContext) {
        this.macros = ctx.macros ?? defaultMacros();
    }

    warn(code: WarningCode, detail?: string): void {
        this.warnings.push(detail === undefined ? { code } : { code, detail });
    }

    text(value: string): string {
        // "&" only where it would start an entity reference such as &nbsp;.
        return collapse(value).replace(/[\\`*_[\]<>~]|&(?=#?\w+;)/g, "\\$&");
    }

    link(label: string, href: string): string {
        // A linked image becomes a link with the image's text, and the image follows it.
        const images = label.match(IMAGES) ?? [];
        const text = label.replace(IMAGES, (mark) => this.text(this.imageAt(mark).alt)).trim() || (images.length ? this.text(href) : label);
        return `[${text}](${linkTarget(href)})${images.join("")}`;
    }

    colored(markdown: string, colors: Colors): string {
        return hasColor(colors) && !this.ctx.withoutHtml ? wrap(colorTag(colors), markdown, COLOR_END) : markdown;
    }

    private image(alt: string, href: string, width?: number): string {
        this.images.push({ alt: collapse(alt), url: linkTarget(href), width });
        return `${MARK}${this.images.length - 1}${MARK}`;
    }

    private imageAt(mark: string): ImageTag {
        return this.images[Number(mark.slice(MARK.length, -MARK.length))];
    }

    /** The complete text with its images, each at a width when it was given one. */
    withImages(markdown: string): string {
        return markdown.replace(IMAGES, (mark) => {
            const image = this.imageAt(mark);
            return image.width && !this.ctx.withoutHtml ? imageTag(image) : `!${this.link(this.text(image.alt), image.url)}`;
        });
    }

    blocks(nodes: readonly XmlNode[]): string {
        return this.blockList(nodes).join("\n\n");
    }

    inline(nodes: readonly XmlNode[]): string {
        return nodes.map((node) => this.inlineNode(node)).join("");
    }

    /** Blocks of a node list; running text between block elements becomes paragraphs. */
    private blockList(nodes: readonly XmlNode[]): string[] {
        const out: string[] = [];
        let run = "";
        const flush = (): void => {
            for (const part of run.split(IMAGE_PARTS)) {
                const block = isImage(part) ? part : escapeLineStarts(fold(part));
                if (block) out.push(block);
            }
            run = "";
        };
        for (const node of nodes) {
            const rendered = isElement(node) ? this.element(node) : undefined;
            if (rendered === undefined) run += this.inlineNode(node);
            else if ("inline" in rendered) run += rendered.inline;
            else {
                flush();
                out.push(...rendered.blocks.filter((block) => block.trim()));
            }
        }
        flush();
        return out;
    }

    private inlineNode(node: XmlNode): string {
        if (!isElement(node)) return this.text(node);
        const rendered = this.element(node);
        if (rendered !== undefined) return "inline" in rendered ? rendered.inline : ` ${oneLine(rendered.blocks.join(" "))} `;
        return this.colored(this.inlineElement(node), cssColors(node.attrs.style));
    }

    private inlineElement(node: XmlElement): string {
        const inner = (): string => this.inline(node.children);
        switch (node.name) {
            case "br":
                return HARD_BREAK;
            case "strong":
            case "b":
                return wrap("**", inner());
            case "em":
            case "i":
                return wrap("*", inner());
            case "s":
            case "del":
            case "strike":
                return wrap("~~", inner());
            case "u":
            case "ins":
                return this.ctx.withoutHtml ? inner() : wrap(UNDERLINE, inner(), UNDERLINE_END);
            case "code":
            case "tt":
                return inlineCode(textOf(node));
            case "a": {
                const href = node.attrs.href;
                const label = inner().trim();
                // A macro inside may be a link already, and Markdown has no link in a link.
                return href && !ONE_LINK.test(label) ? this.link(label || this.text(href), href) : label;
            }
            case "img":
                return node.attrs.src ? this.image(node.attrs.alt ?? "", node.attrs.src, pixels(node.attrs.width)) : "";
            case "time":
                return this.text(node.attrs.datetime ?? textOf(node));
            case "ac:link":
                return this.acLink(node);
            case "ac:image":
                return this.acImage(node);
            case "ac:emoticon":
                return node.attrs["ac:emoji-fallback"] ?? EMOTICONS[node.attrs["ac:name"] ?? ""] ?? "";
            case "ac:placeholder":
            case "ac:parameter":
                return "";
            default:
                // u, span, font, sub, sup, ac:inline-comment-marker and unknown elements: their content only.
                return inner();
        }
    }

    /** Block-level elements and macros. */
    private element(el: XmlElement): Rendered {
        const heading = HEADING.exec(el.name);
        if (heading) {
            const [text, images] = this.withoutImages(oneLine(fold(this.inline(el.children))));
            // A trailing run of "#" after a space would be read as the closing sequence and dropped.
            const kept = text.replace(/(^|\s)(#+)$/, "$1\\$2");
            return { blocks: [...(text ? [`${"#".repeat(Math.min(6, Number(heading[1]) + HEADING_SHIFT))} ${kept}`] : []), ...images] };
        }
        if (CONTAINERS.has(el.name)) return { blocks: this.blockList(el.children) };
        if (MACROS.has(el.name)) return fromMacro(this.macros.convert(macroCall(el), this));
        switch (el.name) {
            case "ul":
            case "ol":
                return { blocks: [this.list(el, el.name === "ol")] };
            case "blockquote": {
                const blocks = this.blockList(el.children);
                const images = blocks.filter(isImage);
                if (images.length) this.warn("image-moved");
                return { blocks: [quote(blocks.filter((block) => !isImage(block)).join("\n\n")), ...images] };
            }
            case "pre":
                return { blocks: [codeFence("", textOf(el))] };
            case "hr":
                return { blocks: ["---"] };
            case "table":
                return { blocks: this.table(el) };
            case "ac:task-list":
                return { blocks: this.tasks(el) };
            case "ac:adf-extension": {
                // Newer Cloud content: the fallback is the storage rendering of a node the old format cannot express.
                const fallback = firstChild(el, "ac:adf-fallback");
                return { blocks: fallback ? this.blockList(fallback.children) : [] };
            }
            default:
                return undefined;
        }
    }

    reference(ref: XmlElement, label?: string): string {
        switch (ref.name) {
            case "ri:page":
            case "ri:blog-post": {
                const page = pageRef(ref);
                const text = label || this.text(page.title);
                const internal = this.ctx.pageHref(page);
                if (internal) return this.link(text, internal);
                this.warn("link-unresolved", page.title);
                const external = this.ctx.sourcePageHref(page);
                return external ? this.link(text, external) : text;
            }
            case "ri:attachment": {
                const file = attachmentRef(ref);
                const text = label || this.text(file.fileName);
                const href = this.ctx.attachmentHref(file);
                if (href) return this.link(text, href);
                this.warn("attachment-missing", file.fileName);
                return text;
            }
            case "ri:user": {
                const user: UserRef = { userKey: ref.attrs["ri:userkey"], username: ref.attrs["ri:username"], accountId: ref.attrs["ri:account-id"] };
                const name = this.ctx.userName(user);
                if (!name) this.warn("user-unknown", user.username ?? user.userKey ?? user.accountId);
                const id = this.ctx.userId?.(user);
                if (id && name && !label) return this.link(`@${this.text(name)}`, personHref(id));
                return label || this.text(name ?? user.username ?? "");
            }
            case "ri:url": {
                const href = ref.attrs["ri:value"];
                return href ? this.link(label || this.text(href), href) : label ?? "";
            }
            default:
                // ri:space, ri:shortcut and the like have no counterpart; the text stays.
                return label ?? "";
        }
    }

    private acLink(el: XmlElement): string {
        const plain = firstChild(el, "ac:plain-text-link-body");
        const rich = firstChild(el, "ac:link-body");
        const label = plain ? this.text(textOf(plain)).trim() : rich ? this.inline(rich.children).trim() : undefined;
        const target = childElements(el).find((child) => child.name.startsWith("ri:"));
        // Without a target the link points at an anchor on the same page; WikiRazom anchors its own headings.
        return target ? this.reference(target, label) : label ?? "";
    }

    private acImage(el: XmlElement): string {
        const alt = el.attrs["ac:alt"] ?? el.attrs["ac:title"] ?? "";
        const width = pixels(el.attrs["ac:width"]);
        const target = firstChild(el, "ri:attachment", "ri:url");
        if (!target) return "";
        if (target.name === "ri:url") return target.attrs["ri:value"] ? this.image(alt, target.attrs["ri:value"], width) : "";
        const file = attachmentRef(target);
        const href = this.ctx.attachmentHref(file);
        if (href) return this.image(alt || file.fileName, href, width ?? this.widthAtHeight(file, pixels(el.attrs["ac:height"])));
        this.warn("attachment-missing", file.fileName);
        return "";
    }

    private widthAtHeight(file: AttachmentRef, height: number | undefined): number | undefined {
        const size = height ? this.ctx.imageSize?.(file) : undefined;
        return height && size ? Math.max(1, Math.round((height * size.width) / size.height)) : undefined;
    }

    private list(el: XmlElement, ordered: boolean): string {
        return itemsOf(el)
            .map((item, index) => {
                const marker = ordered ? `${index + 1}.` : "-";
                const indent = " ".repeat(marker.length + 1);
                // The editor keeps one line of text per item: its paragraphs join with spaces, a nested list follows
                // on the next line, and other blocks after a blank one (the editor lifts those out of the list).
                let body = "";
                let inText = false;
                for (const block of this.blockList(item)) {
                    const paragraph = isParagraph(block) && !isImage(block);
                    const separator = !body ? "" : paragraph && inText ? " " : isList(block) ? "\n" : "\n\n";
                    body += separator + (paragraph ? oneLine(block) : block);
                    inText = paragraph;
                }
                return `${marker} ${body.split("\n").map((line, i) => (i && line ? indent + line : line)).join("\n")}`.trimEnd();
            })
            .join("\n");
    }

    /**
     * A table, then the images of its cells, which keep a link to each in its place. Merged and filled cells need the HTML
     * form of a table; a cell of a pipe table is one line of text.
     */
    private table(el: XmlElement): string[] {
        const images: string[] = [];
        const rows = rowsOf(el);
        const nested = this.inCell;
        this.inCell = true;
        // Each position of the grid holds the cell that starts there, or null under a merged one.
        const grid: (SourceCell | null)[][] = rows.map(() => []);
        const cells = rows.map((row, r) => {
            let column = 0;
            return childElements(row)
                .filter((child) => child.name === "td" || child.name === "th")
                .map((el): SourceCell => {
                    while (grid[r][column] !== undefined) column++;
                    // Spans are clipped as browsers do: rows to the end of the table, columns to the HTML limit.
                    const colspan = Math.min(MAX_COLSPAN, Math.max(1, Number(el.attrs.colspan) || 1));
                    const rowspan = Math.min(rows.length - r, Math.max(1, Number(el.attrs.rowspan) || 1));
                    const blocks = this.blockList(el.children);
                    const texts = blocks.filter((block) => !isImage(block));
                    images.push(...(blocks.join("").match(IMAGES) ?? []));
                    const cell: SourceCell = {
                        colspan,
                        rowspan,
                        header: el.name === "th",
                        background: fillOf(el),
                        blocks: blocks.map((block) => block.replace(IMAGES, (mark) => this.link(this.text(this.imageAt(mark).alt), this.imageAt(mark).url))),
                        paragraphs: texts.length,
                        text: texts.every(isParagraph),
                    };
                    for (let dr = 0; dr < rowspan; dr++) for (let dc = 0; dc < colspan; dc++) grid[r + dr][column + dc] = dr === 0 && dc === 0 ? cell : null;
                    column += colspan;
                    return cell;
                });
        });
        this.inCell = nested;
        const width = Math.max(0, ...grid.map((row) => row.length));
        if (width === 0) return images;
        const all = cells.flat();
        const merged = all.some((cell) => cell.colspan > 1 || cell.rowspan > 1);
        const asHtml = !this.ctx.withoutHtml && !nested && (merged || all.some((cell) => cell.background));
        // A cell of the wiki holds text: lists and other blocks lose their shape, and in a pipe table so do merged cells and paragraphs.
        if (all.some((cell) => !cell.text) || (!asHtml && (merged || all.some((cell) => cell.paragraphs > 1)))) this.warn("table-flattened");
        if (images.length) this.warn("image-moved");
        const positions = Array.from({ length: width }, (_, column) => column);
        if (asHtml) {
            const rowsHtml = cells.map((row, r) => [
                ...row.map(({ blocks, ...cell }) => ({ ...cell, content: cellContent(blocks) })),
                ...positions.filter((column) => grid[r][column] === undefined).map(() => ({ content: "" })),
            ]);
            return [tableHtml(rowsHtml), ...images];
        }
        // A pipe table needs a header row: the first row is it, whether or not Confluence marked it with th.
        const [headers, ...body] = grid.map((row) => positions.map((column) => oneLine(row[column]?.blocks.join(" ") ?? "")));
        return [tableBlock(headers, body), ...images];
    }

    /** One-line text without its images, and the images, which follow it as blocks. */
    private withoutImages(text: string): [string, string[]] {
        const images = text.match(IMAGES) ?? [];
        if (images.length) this.warn("image-moved");
        return [text.replace(IMAGES, "").replace(/ {2,}/g, " ").trim(), images];
    }

    /** A checklist, then the images of its items: an item is one line of text. */
    private tasks(el: XmlElement): string[] {
        const items: { text: string; checked: boolean }[] = [];
        const images: string[] = [];
        const collect = (list: XmlElement): void => {
            for (const task of childElements(list)) {
                if (task.name === "ac:task-list") collect(task);
                if (task.name !== "ac:task") continue;
                const body = firstChild(task, "ac:task-body");
                const nested = body ? childElements(body).filter((child) => child.name === "ac:task-list") : [];
                const own = body ? body.children.filter((node) => !nested.includes(node as XmlElement)) : [];
                const status = firstChild(task, "ac:task-status");
                const [text, pictures] = this.withoutImages(oneLine(fold(this.inline(own))));
                images.push(...pictures);
                items.push({ text, checked: status !== undefined && textOf(status).trim() === "complete" });
                // A checklist has one level: nested tasks follow their parent.
                nested.forEach(collect);
            }
        };
        collect(el);
        const filled = items.filter((item) => item.text);
        return [...(filled.length ? [checklistBlock(filled)] : []), ...images];
    }
}

interface SourceCell {
    colspan: number;
    rowspan: number;
    header: boolean;
    background?: PaletteColor;
    /** Markdown blocks of the cell, a link in the place of each image. */
    blocks: string[];
    /** Number of its blocks without the images. */
    paragraphs: number;
    /** True when those blocks are all paragraphs. */
    text: boolean;
}

/** Fill of a table cell. Grey on a header cell is how Confluence draws every header, not a colour someone chose. */
function fillOf(cell: XmlElement): PaletteColor | undefined {
    const fill = backgroundColor(cell.attrs["data-highlight-colour"]) ?? cssColors(cell.attrs.style).background;
    return cell.name === "th" && fill === "gray" ? undefined : fill;
}

const fromMacro = (output: MacroOutput): Rendered =>
    output === null ? { inline: "" } : "inline" in output ? { inline: output.inline } : { blocks: [output.block] };

/**
 * What each item of a list holds. The old editor puts a nested list beside the items, not in one: it belongs to the item
 * before it, and where there is none, its own items take its place.
 */
function itemsOf(list: XmlElement): XmlNode[][] {
    const items: XmlNode[][] = [];
    for (const child of list.children) {
        const element = isElement(child) ? child : undefined;
        if (element?.name === "li") items.push([...element.children]);
        else if (items.length) items[items.length - 1].push(child);
        else if (element?.name === "ul" || element?.name === "ol") items.push(...itemsOf(element));
        else if (textOf(child).trim()) items.push([child]);
    }
    return items;
}

function rowsOf(table: XmlElement): XmlElement[] {
    return childElements(table).flatMap((child) =>
        child.name === "tr"
            ? [child]
            : ["thead", "tbody", "tfoot"].includes(child.name)
              ? childElements(child).filter((row) => row.name === "tr")
              : [],
    );
}

function pageRef(el: XmlElement): PageRef {
    const spaceKey = el.attrs["ri:space-key"];
    return { title: el.attrs["ri:content-title"] ?? "", ...(spaceKey ? { spaceKey } : {}) };
}

function attachmentRef(el: XmlElement): AttachmentRef {
    const holder = firstChild(el, "ri:page", "ri:blog-post");
    return { fileName: el.attrs["ri:filename"] ?? "", ...(holder ? { page: pageRef(holder) } : {}) };
}

/** A size attribute in whole pixels ("300" or "300px"); a percentage has no counterpart. */
function pixels(value: string | undefined): number | undefined {
    const match = /^(\d+)(?:\.\d+)?(?:px)?$/.exec(value?.trim() ?? "");
    return match ? Number(match[1]) || undefined : undefined;
}

/** An address inside Markdown: a space or a parenthesis would end it. */
const linkTarget = (href: string): string => href.replace(/[ ()]/g, (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);

const collapse = (text: string): string => text.replace(/[\s\u00a0]+/g, " ");

/** Inline Markdown as one paragraph: runs of spaces folded, spaces around hard breaks and at the edges dropped. */
const fold = (run: string): string =>
    run
        .replace(/ {2,}/g, " ")
        .replace(/ *\\\n */g, HARD_BREAK)
        .replace(/^(?:\\\n| )+|(?:\\\n| )+$/g, "");

/** Text that must stay on one line (a heading, a table cell, a checklist item): hard breaks become spaces. */
const oneLine = (markdown: string): string => markdown.replace(/\s*\\?\n\s*/g, " ").trim();

/** A line of a paragraph that starts like a heading, quote, list item or rule would turn into one. */
const escapeLineStarts = (paragraph: string): string =>
    paragraph
        .split("\n")
        .map((line) => line.replace(/^(\d+)([.)](?: |$))/, "$1\\$2").replace(/^(#{1,6}(?: |$)|[-+](?: |$)|-{3,}$)/, "\\$1"))
        .join("\n");

const isList = (block: string): boolean => /^(?:[-*+]|\d+\.) /.test(block);

const isImage = (block: string): boolean => ONE_IMAGE.test(block);

const isParagraph = (block: string): boolean => !/^(?:#{1,6} |[-*+] |\d+\. |>|\||`{3,}|---$|<(?:table|details)>)|\n\n/.test(block);

/**
 * Emphasis or a colour around the trimmed text: Markdown needs the markers next to the text, spaces and hard breaks outside. Images
 * stay outside the markers, so lifting them out leaves the emphasis whole.
 */
function wrap(marker: string, content: string, end = marker): string {
    return content
        .split(IMAGE_PARTS)
        .map((part) => (isImage(part) ? part : emphasis(marker, part, end)))
        .join("");
}

function emphasis(marker: string, content: string, end: string): string {
    const match = /^((?:\s|\\\n)*)([\s\S]*?)((?:\s|\\\n)*)$/.exec(content);
    return match?.[2] ? `${match[1]}${marker}${match[2]}${end}${match[3]}` : content;
}

function inlineCode(text: string): string {
    const flat = collapse(text);
    if (!flat.trim()) return flat;
    const ticks = "`".repeat(Math.max(0, ...(flat.match(/`+/g) ?? []).map((run) => run.length)) + 1);
    const pad = flat.startsWith("`") || flat.endsWith("`") ? " " : "";
    return `${ticks}${pad}${flat}${pad}${ticks}`;
}

const quote = (markdown: string): string =>
    markdown
        .split("\n")
        .map((line) => (line.trim() ? `> ${line}` : ">"))
        .join("\n");
