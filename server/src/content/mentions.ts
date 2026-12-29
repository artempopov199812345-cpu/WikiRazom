/**
 * A mention of a person: a link to them, named with "@".
 *
 *   Ask [@Olena Koval](/u/<id>) about this.
 *
 * An ordinary Markdown link, so every reader and writer of a page keeps it as it is. The name is the one the person had when
 * mentioned; the id says who it is. Pure: the browser bundle uses it as well.
 */
export interface Person {
    id: string;
    name: string;
}

const PERSON_HREF = /^\/u\/([\w-]{1,100})$/;
/** The label is bounded, so a text full of "[@" is still read in linear time. */
const MENTION = /\[@((?:\\.|[^\]\\\n]){1,400})\]\(\/u\/([\w-]{1,100})\)/g;

export const personHref = (id: string): string => `/u/${id}`;

/** Id of the person a link mentions; undefined for any other link. */
export const mentionedPerson = (href: string | null | undefined): string | undefined => PERSON_HREF.exec(href ?? "")?.[1];

/** A text in order: its plain pieces, and the people mentioned between them. */
export function splitMentions(text: string): (string | Person)[] {
    const parts: (string | Person)[] = [];
    let end = 0;
    for (const match of text.matchAll(MENTION)) {
        if (match.index > end) parts.push(text.slice(end, match.index));
        parts.push({ id: match[2], name: match[1].replace(/\\(.)/g, "$1") });
        end = match.index + match[0].length;
    }
    if (end < text.length) parts.push(text.slice(end));
    return parts;
}

/** Ids of the people a text mentions. */
export const mentionedIn = (text: string): Set<string> => new Set(splitMentions(text).flatMap((part) => (typeof part === "string" ? [] : [part.id])));

/** A text with each mention as "@Name". */
export const plainMentions = (text: string): string =>
    splitMentions(text)
        .map((part) => (typeof part === "string" ? part : `@${part.name}`))
        .join("");
