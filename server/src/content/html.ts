/** The little HTML that stored Markdown holds (collapsible blocks, images with a width, coloured text, merged table cells): escaping and reading back. */

export const oneLine = (text: string): string => text.replace(/\s*[\r\n]+\s*/g, " ");

/** Escapes what HTML would read as markup: "<" always, "&" only where it would start a character reference. */
export const escapeText = (text: string): string => text.replace(/&(?=#?[a-z0-9]+;)/gi, "&amp;").replace(/</g, "&lt;");

/** ">" too, so a tag always ends at its first ">". */
export const escapeAttribute = (text: string): string => text.replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const REFERENCES: Readonly<Record<string, string>> = { "&quot;": '"', "&lt;": "<", "&gt;": ">", "&amp;": "&" };

/** Text of what escapeText or escapeAttribute wrote. */
export const unescapeHtml = (html: string): string => html.replace(/&(?:quot|lt|gt|amp);/g, (reference) => REFERENCES[reference]);
