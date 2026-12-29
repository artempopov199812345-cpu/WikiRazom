/*
 * Markdown bridge for the rich editor, as plain functions over block JSON.
 *
 * Stored content is Markdown, so every custom block has a Markdown form that the stock BlockNote serializer can write:
 *   chart    -> ```chart fence with the JSON spec          (codeBlock, language "chart")
 *   kpi      -> ```kpi fence with the JSON spec            (codeBlock, language "kpi")
 *   mermaid  -> ```mermaid fence                           (codeBlock, language "mermaid")
 *   math     -> ```math fence with the TeX source          (codeBlock, language "math")
 *   callout  -> GitHub alert: "> [!NOTE]" then the text in the quote lines (quote starting with [!TYPE])
 *
 * Reading goes the other way. A ```chart or ```kpi fence becomes a block only when its JSON is a valid spec; otherwise
 * it stays a code block, so nothing is lost. Unknown languages and unknown [!TYPE] markers stay as they are.
 *
 * Pure: no React and no BlockNote import, so the server tests run the same conversion as the browser.
 */
import { type InlineNode, inlineNodes, plainText } from "../../../server/src/content/model.js";
import { flattenForMarkdown } from "../blockFlatten.js";
import { parseChartSpec } from "./chartSpec.js";
import { parseKpiSpec } from "./kpiSpec.js";

/** A block as the editor and the Markdown serializer see it. Loose on purpose: BlockNote's own types stay in the editor. */
export interface CoreBlock {
    id?: string;
    type: string;
    props?: Record<string, unknown>;
    content?: unknown;
    children?: CoreBlock[];
}

export const CALLOUT_TYPES = ["note", "tip", "important", "warning", "caution"] as const;
export type CalloutType = (typeof CALLOUT_TYPES)[number];

const CALLOUT_MARKER: Record<CalloutType, string> = {
    note: "NOTE",
    tip: "TIP",
    important: "IMPORTANT",
    warning: "WARNING",
    caution: "CAUTION",
};

/** Matches the GitHub alert marker at the start of a quote's first text node, e.g. "[!NOTE]" or "[!tip] text". */
const MARKER_AT_START = /^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\][ \t]*(?:\r?\n)*[ \t]?/i;

/** An alert opening line as the serializer writes it: "> [!NOTE]", optionally with the hard-break backslash. */
const ALERT_OPENING_LINE = /^> \[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\\?$/i;

/** Block types that exist only in the editor and become code fences in Markdown. */
const CODE_FENCE_TYPES: Record<string, string> = { chart: "chart", kpi: "kpi", mermaid: "mermaid", math: "math" };

/** Inline content of the quote that a callout becomes: the marker line first, then the body. */
function calloutQuoteContent(type: CalloutType, content: unknown): InlineNode[] {
    const marker = `[!${CALLOUT_MARKER[type]}]`;
    const body = inlineNodes(content);
    const hasBody = body.some((node) => typeof node.text !== "string" || node.text.length > 0);
    if (!hasBody) return [{ type: "text", text: marker, styles: {} }];
    return [{ type: "text", text: `${marker}\n`, styles: {} }, ...body];
}

function calloutTypeOf(value: unknown): CalloutType {
    return typeof value === "string" && (CALLOUT_TYPES as readonly string[]).includes(value) ? (value as CalloutType) : "note";
}

/** Converts editor-only blocks into the codeBlock and quote blocks that Markdown can express. Input is not mutated. */
export function toCoreBlocks(blocks: readonly CoreBlock[]): CoreBlock[] {
    return blocks.map((block) => {
        const children = block.children ? toCoreBlocks(block.children) : undefined;
        const fence = CODE_FENCE_TYPES[block.type];
        if (fence) {
            const source = plainText(block.props?.[fence === "mermaid" || fence === "math" ? "source" : "spec"]);
            return withChildren({ id: block.id, type: "codeBlock", props: { language: fence }, content: source }, children);
        }
        if (block.type === "callout") {
            const type = calloutTypeOf(block.props?.type);
            return withChildren({ id: block.id, type: "quote", props: {}, content: calloutQuoteContent(type, block.content) }, children);
        }
        return withChildren({ ...block }, children);
    });
}

/** Attaches children only when there are some, so converted blocks carry no empty `children` array. */
function withChildren(block: CoreBlock, children: CoreBlock[] | undefined): CoreBlock {
    const result: CoreBlock = { ...block };
    if (result.id === undefined) delete result.id;
    if (children && children.length > 0) result.children = children;
    else delete result.children;
    return result;
}

/** Parses the quote's inline content as a callout. Null for an ordinary quote or an unknown marker. */
export function parseCallout(content: unknown): { type: CalloutType; content: InlineNode[] } | null {
    const nodes = inlineNodes(content);
    const first = nodes[0];
    if (!first || first.type !== "text" || typeof first.text !== "string") return null;
    const match = MARKER_AT_START.exec(first.text);
    if (!match) return null;
    const type = (Object.keys(CALLOUT_MARKER) as CalloutType[]).find((key) => CALLOUT_MARKER[key] === match[1].toUpperCase());
    if (!type) return null;

    // The Markdown parser indents every continuation line of a quote by one space; the body keeps the author's text.
    const body = [{ ...first, text: first.text.slice(match[0].length) }, ...nodes.slice(1)]
        .map((node) => (typeof node.text === "string" ? { ...node, text: node.text.replace(/\n /g, "\n") } : node))
        .filter((node) => !(node.type === "text" && node.text === ""));
    return { type, content: body };
}

/** Turns parsed Markdown blocks back into editor blocks: valid chart, mermaid and math fences and [!TYPE] quotes. */
export function fromCoreBlocks(blocks: readonly CoreBlock[]): CoreBlock[] {
    return blocks.map((block) => {
        const children = block.children ? fromCoreBlocks(block.children) : undefined;
        if (block.type === "codeBlock") {
            const language = typeof block.props?.language === "string" ? block.props.language : "";
            const source = plainText(block.content);
            if (language === "mermaid" || language === "math") {
                return withChildren({ type: language, props: { source } }, children);
            }
            // A chart or kpi fence that is not valid JSON or not a valid spec stays a code block with its text intact.
            if (language === "chart" && parseChartSpec(source).ok) {
                return withChildren({ type: "chart", props: { spec: source } }, children);
            }
            if (language === "kpi" && parseKpiSpec(source).ok) {
                return withChildren({ type: "kpi", props: { spec: source } }, children);
            }
            return withChildren({ ...block }, children);
        }
        if (block.type === "quote") {
            const callout = parseCallout(block.content);
            if (callout) {
                return withChildren({ type: "callout", props: { type: callout.type }, content: callout.content }, children);
            }
        }
        return withChildren({ ...block }, children);
    });
}

/**
 * The serializer writes a line break inside a quote as a trailing backslash. Inside an alert that breaks the GitHub
 * syntax ("> [!NOTE]\" is not an alert), so the backslash is removed from every line of an alert quote.
 */
export function tidyCalloutMarkdown(markdown: string): string {
    const out: string[] = [];
    let inAlert = false;
    for (const line of markdown.split("\n")) {
        if (ALERT_OPENING_LINE.test(line)) {
            inAlert = true;
            out.push(line.replace(/\\$/, ""));
        } else if (inAlert && line.startsWith(">")) {
            out.push(line.replace(/\\$/, ""));
        } else {
            inAlert = false;
            out.push(line);
        }
    }
    return out.join("\n");
}

/** Blocks in the form the Markdown serializer must receive: custom blocks converted, then nesting flattened. */
export function prepareForMarkdown(blocks: readonly CoreBlock[]): CoreBlock[] {
    return flattenForMarkdown(toCoreBlocks(blocks));
}

/**
 * Edit mode hides the leading H1 when it repeats the page title (the title has its own input). This takes that block out
 * of the document and returns it, so it can be put back with restoreLeadingTitle. Only a level-1 heading that is the
 * first block counts; the comparison ignores case and surrounding spaces. Pure: the input is not mutated.
 */
export function splitLeadingTitle<T extends CoreBlock>(blocks: readonly T[], title: string | undefined): { heading: T | null; blocks: T[] } {
    const wanted = title?.trim().toLowerCase();
    const [first, ...rest] = blocks;
    const isTitle =
        !!wanted &&
        !!first &&
        first.type === "heading" &&
        Number(first.props?.level ?? 1) === 1 &&
        plainText(first.content).trim().toLowerCase() === wanted;
    return isTitle ? { heading: first, blocks: rest } : { heading: null, blocks: [...blocks] };
}

/**
 * Puts the block that splitLeadingTitle removed back in front of the document, so the stored Markdown is the same as
 * before. A body that holds only empty paragraphs (the editor's placeholder for an empty page) is dropped, so a page that
 * was only its heading is stored as only its heading.
 */
export function restoreLeadingTitle<T extends CoreBlock>(blocks: readonly T[], heading: T | null): T[] {
    if (!heading) return [...blocks];
    const onlyEmptyParagraphs = blocks.every((block) => block.type === "paragraph" && plainText(block.content) === "" && !block.children?.length);
    return onlyEmptyParagraphs ? [heading] : [heading, ...blocks];
}

/**
 * The heading that splitLeadingTitle removed, brought up to a renamed title. The heading was split off for `fromTitle`;
 * when the title field now says `toTitle` (both trimmed, compared exactly), its text becomes the new title, so the stored
 * Markdown starts with the new title and read mode does not show the old one as a second heading. An unchanged or empty
 * title returns the heading as it was, with its spelling and formatting. Pure: the input is not mutated.
 */
export function renameLeadingTitle<T extends CoreBlock>(heading: T | null, fromTitle: string | undefined, toTitle: string | undefined): T | null {
    if (!heading) return null;
    const next = toTitle?.trim() ?? "";
    if (!next || next === (fromTitle?.trim() ?? "")) return heading;
    return { ...heading, content: [{ type: "text", text: next, styles: {} }] };
}
