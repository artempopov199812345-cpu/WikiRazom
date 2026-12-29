/** One writer of stored documents, for the editor and for the server's normalizer. Pure: the browser bundle uses it as well. */
import { writeMarkdown } from "./collapsible.js";
import { withImageWidths } from "./images.js";
import { withInlineTags } from "./inline-tags.js";
import type { MarkdownBlock } from "./model.js";
import { withHtmlTables } from "./tables.js";

/**
 * Markdown of a document: `serialize` writes what Markdown has a form for, and the modules of this folder the rest. The
 * colours of whole blocks have to be on their text already (spreadBlockColors).
 */
export function writeDocument<T extends MarkdownBlock>(blocks: readonly T[], serialize: (blocks: T[]) => string): string {
    return writeMarkdown(blocks, withHtmlTables(withInlineTags(withImageWidths(serialize))));
}
