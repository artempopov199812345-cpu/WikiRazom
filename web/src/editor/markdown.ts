/*
 * Markdown bridge of the live editor: the BlockNote document <-> the Markdown stored on the server.
 * The conversion rules are in markdown-core.ts (shared with the server tests); this file only connects them to the editor.
 */
import type { BlockNoteEditor } from "@blocknote/core";
import { writeMarkdown } from "../../../server/src/content/collapsible.js";
import { withImageWidths } from "../../../server/src/content/images.js";
import { fromCoreBlocks, prepareForMarkdown, tidyCalloutMarkdown, type CoreBlock } from "./markdown-core";

type AnyEditor = BlockNoteEditor<any, any, any>;

/**
 * Markdown of the given blocks. Custom blocks become fences and alerts, collapsible blocks <details>, images with a width
 * <img>; nested non-list blocks are flattened.
 */
export function toMarkdown(editor: AnyEditor, blocks: readonly unknown[]): string {
    const prepared = prepareForMarkdown(blocks as CoreBlock[]);
    const serialize = (run: CoreBlock[]) => editor.blocksToMarkdownLossy(run as unknown as Parameters<AnyEditor["blocksToMarkdownLossy"]>[0]);
    return tidyCalloutMarkdown(writeMarkdown(prepared, withImageWidths(serialize)));
}

/** Editor blocks for stored Markdown: valid chart, mermaid and math fences and [!TYPE] quotes become custom blocks. */
export function fromMarkdown<E extends AnyEditor>(editor: E, markdown: string): Parameters<E["replaceBlocks"]>[1] {
    const parsed = editor.tryParseMarkdownToBlocks(markdown) as unknown as CoreBlock[];
    return fromCoreBlocks(parsed) as unknown as Parameters<E["replaceBlocks"]>[1];
}
