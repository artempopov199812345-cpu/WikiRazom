/**
 * Confluence macros to Markdown. One converter per macro name; a name without one goes to the fallback, which leaves a
 * visible note on the page and a warning in the report. A team with its own plugins registers converters on the
 * registry instead of editing this file: defaultMacros().register("drawio", ...).
 */
import { calloutBlock, CALLOUT_KINDS, codeFence } from "../../content/blocks.js";
import { collapsibleBlock } from "../../content/collapsible.js";
import { backgroundColor } from "../../content/colors.js";
import type { StorageRenderer } from "./storage.js";
import { childElements, findDescendant, textOf, type XmlElement, type XmlNode } from "./xml.js";

export interface MacroCall {
    /** Lower-case macro name. */
    name: string;
    /** Parameters by name; the default parameter (ac:default-parameter in older storage) has the empty name. */
    params: ReadonlyMap<string, XmlElement>;
    /** Content of ac:rich-text-body. */
    body?: readonly XmlNode[];
    /** Content of ac:plain-text-body. */
    text?: string;
}

/** A macro becomes a block, a piece of running text, or nothing. */
export type MacroOutput = { block: string } | { inline: string } | null;

export type MacroConverter = (call: MacroCall, render: StorageRenderer) => MacroOutput;

export class MacroRegistry {
    private readonly converters = new Map<string, MacroConverter>();

    constructor(private readonly fallback: MacroConverter) {}

    register(names: string | readonly string[], converter: MacroConverter): this {
        for (const name of typeof names === "string" ? [names] : names) this.converters.set(name.toLowerCase(), converter);
        return this;
    }

    convert(call: MacroCall, render: StorageRenderer): MacroOutput {
        return (this.converters.get(call.name) ?? this.fallback)(call, render);
    }
}

/** ac:structured-macro, or ac:macro from older storage, as a call. */
export function macroCall(el: XmlElement): MacroCall {
    const params = new Map<string, XmlElement>();
    let body: XmlNode[] | undefined;
    let text: string | undefined;
    for (const child of childElements(el)) {
        if (child.name === "ac:parameter") params.set(child.attrs["ac:name"] ?? "", child);
        else if (child.name === "ac:default-parameter") params.set("", child);
        else if (child.name === "ac:rich-text-body") body = child.children;
        else if (child.name === "ac:plain-text-body") text = textOf(child);
    }
    return { name: (el.attrs["ac:name"] ?? "").toLowerCase(), params, body, text };
}

export const paramText = (call: MacroCall, name: string): string => {
    const param = call.params.get(name);
    return param ? textOf(param).trim() : "";
};

/** The first ri:page, ri:attachment or ri:user reference inside the parameters. */
const paramReference = (call: MacroCall, ...names: string[]): XmlElement | undefined =>
    findDescendant([...call.params.values()], ...names);

const blockOf = (markdown: string): MacroOutput => (markdown.trim() ? { block: markdown } : null);

const bodyOf = (call: MacroCall, render: StorageRenderer): string => (call.body ? render.blocks(call.body) : "");

/** Unknown macro: a warning callout linking to the original, then whatever content the macro wrapped. */
export const unsupportedMacro: MacroConverter = (call, render) => {
    render.warn("macro-unsupported", call.name);
    const { labels, sourceUrl } = render.ctx;
    const note = `${render.text(labels.macroNotImported(call.name))} ${render.link(labels.original, sourceUrl)}`;
    const body = bodyOf(call, render);
    return { block: body ? `${calloutBlock("warning", note)}\n\n${body}` : calloutBlock("warning", note) };
};

const callout =
    (kind: (typeof CALLOUT_KINDS)[number]): MacroConverter =>
    (call, render) => {
        const body = bodyOf(call, render);
        const title = paramText(call, "title");
        return body || title ? { block: calloutBlock(kind, body, title ? render.text(title) : undefined) } : null;
    };

const code: MacroConverter = (call) => {
    const language = (paramText(call, "language") || paramText(call, "")).toLowerCase();
    return { block: codeFence(language === "none" ? "" : language, call.text ?? "") };
};

/** Content macros: their body is the page content, the frame around it is layout only. */
const content: MacroConverter = (call, render) => (paramText(call, "hidden") === "true" ? null : blockOf(bodyOf(call, render)));

/** An expand is a collapsible block; without a title of its own it gets the label Confluence shows ("Expand"). */
const expand: MacroConverter = (call, render) => {
    const body = bodyOf(call, render);
    if (!body) return null;
    const title = paramText(call, "title") || render.ctx.labels.expand;
    return { block: render.inCell ? `**${render.text(title)}**\n\n${body}` : collapsibleBlock(title, body) };
};

/** A status lozenge: bold text on its colour. */
const status: MacroConverter = (call, render) => {
    const title = paramText(call, "title");
    return title ? { inline: render.colored(`**${render.text(title)}**`, { background: backgroundColor(paramText(call, "colour")) }) } : null;
};

/** A single issue keeps its key; an issue list (JQL) has no equivalent. */
const jira: MacroConverter = (call, render) => {
    const key = paramText(call, "key");
    return key ? { inline: render.text(key) } : unsupportedMacro(call, render);
};

/** A macro that shows another page or a file becomes a link to it. */
const reference =
    (...kinds: string[]): MacroConverter =>
    (call, render) => {
        const target = paramReference(call, ...kinds);
        return target ? { block: render.reference(target) } : unsupportedMacro(call, render);
    };

/** A file shown from Google Drive becomes a link to it; the wiki shows Google links as cards. */
const googleFile: MacroConverter = (call, render) => {
    const url = paramText(call, "url") || paramReference(call, "ri:url")?.attrs["ri:value"];
    return url ? { inline: render.link(render.text(url), url) } : unsupportedMacro(call, render);
};

const attachments: MacroConverter = (_call, render) =>
    blockOf(render.ctx.attachments.map((file) => `- ${render.link(render.text(file.fileName), file.href)}`).join("\n"));

/** Navigation WikiRazom shows by itself: the table of contents, child pages, the page tree, anchors. */
const BUILT_IN = ["toc", "children", "pagetree", "pagetreesearch", "anchor", "livesearch"];

/** Lists that Confluence builds at view time; there is nothing to carry over. */
const DYNAMIC = ["recently-updated", "contentbylabel", "content-by-label", "blog-posts", "contributors", "popular-labels", "create-from-template", "change-history"];

/** A Digital Signature block: with a directory the import carries it over as the page's acknowledgement. */
const SIGNATURE = "signature";

const dropped: MacroConverter = (call, render) => {
    render.warn("macro-dropped", call.name);
    return null;
};

export function defaultMacros(): MacroRegistry {
    return new MacroRegistry(unsupportedMacro)
        .register(["info", "panel"], callout("note"))
        .register("note", callout("warning"))
        .register("tip", callout("tip"))
        .register("warning", callout("caution"))
        .register(["code", "noformat"], code)
        .register(["excerpt", "section", "column", "details", "toc-zone", "div"], content)
        .register("expand", expand)
        .register("status", status)
        .register("jira", jira)
        .register(["include", "excerpt-include"], reference("ri:page", "ri:blog-post"))
        .register(["view-file", "viewpdf", "viewdoc", "viewxls", "viewppt", "multimedia"], reference("ri:attachment"))
        .register("profile", reference("ri:user"))
        .register("widget", reference("ri:url"))
        .register("lref-gdrive-file", googleFile)
        .register("attachments", attachments)
        .register(BUILT_IN, () => null)
        .register([...DYNAMIC, SIGNATURE], dropped);
}
