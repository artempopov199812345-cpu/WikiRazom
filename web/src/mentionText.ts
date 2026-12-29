/**
 * Mentions as people type them: who matches what is typed after "@", and the text of a comment with "@Name" in place of the
 * stored link (server/src/content/mentions.ts). Pure, so it can be tested without a browser.
 */
import { type Person, personHref, splitMentions } from "../../server/src/content/mentions.js";
import { escapeLinkLabel } from "./diagrams.js";

const MAX_CHOICES = 8;

const wordsOf = (text: string): string[] => text.toLocaleLowerCase().split(/\s+/).filter(Boolean);

/** People with a name whose words start with those of the query, in any order. */
export function matchPeople(list: readonly Person[], query: string): Person[] {
    const wanted = wordsOf(query);
    const matches = (person: Person): boolean => {
        const words = wordsOf(person.name);
        return wanted.every((start) => words.some((word) => word.startsWith(start)));
    };
    return list.filter(matches).slice(0, MAX_CHOICES);
}

/** An "@" at the start or after a space or bracket, with up to three words after it. Not one inside an email address. */
const QUERY = /(?:^|[\s(])@([^\s@]*(?: [^\s@]+){0,2})$/;

/** What is being typed after "@" at the caret, and where that "@" is. */
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
    const match = QUERY.exec(text.slice(0, caret));
    return match && { start: caret - match[1].length - 1, query: match[1] };
}

export interface MentionText {
    text: string;
    /**
     * The people its "@Name"s stand for, each with the place of the "@". One whose name was deleted or broken stays without a
     * place, and gets one when the name comes back: after an undo, or pasted elsewhere.
     */
    people?: readonly (Person & { at?: number })[];
}

const labelOf = (person: Person): string => `@${person.name}`;

/** A stored text as its author edits it. */
export function readMentions(body: string): MentionText {
    let text = "";
    const people: (Person & { at: number })[] = [];
    for (const part of splitMentions(body)) {
        if (typeof part !== "string") people.push({ ...part, at: text.length });
        text += typeof part === "string" ? part : labelOf(part);
    }
    return { text, people };
}

/** The text after an edit: the mentions move with it. `picked` is the person just chosen from the list. */
export function editMentions(before: MentionText, text: string, picked?: Person): MentionText {
    const people = [...(before.people ?? []), ...(picked ? [picked] : [])];
    if (people.length === 0) return { text };
    // One edit changes one stretch of the text: what is before it stays in place, what is after it moves.
    let start = 0;
    while (start < Math.min(before.text.length, text.length) && before.text[start] === text[start]) start++;
    let same = 0;
    while (same < Math.min(before.text.length, text.length) - start && before.text.at(-1 - same) === text.at(-1 - same)) same++;
    const end = text.length - same;
    const shift = text.length - before.text.length;
    const placed: (Person & { at?: number })[] = people.map(({ at, ...person }: Person & { at?: number }) => {
        if (at === undefined) return person;
        if (at + labelOf(person).length <= start) return { ...person, at };
        return at >= end - shift ? { ...person, at: at + shift } : person;
    });
    const isFree = (at: number, length: number): boolean => placed.every((other) => other.at === undefined || at + length <= other.at || other.at + labelOf(other).length <= at);
    // The latest first, so a namesake just chosen goes before one deleted earlier.
    for (let index = placed.length - 1; index >= 0; index--) {
        const label = labelOf(placed[index]);
        if (placed[index].at !== undefined) continue;
        for (let at = text.indexOf(label, Math.max(0, start - label.length)); at >= 0 && at <= end; at = text.indexOf(label, at + 1)) {
            if (!isFree(at, label.length)) continue;
            placed[index] = { ...placed[index], at };
            break;
        }
    }
    return { text, people: placed };
}

/** The text as it is stored: each mention is a link to its person. */
export function writeMentions({ text, people = [] }: MentionText): string {
    let stored = "";
    let end = 0;
    for (const person of people.filter((one) => one.at !== undefined).sort((a, b) => a.at! - b.at!)) {
        stored += `${text.slice(end, person.at)}[@${escapeLinkLabel(person.name)}](${personHref(person.id)})`;
        end = person.at! + labelOf(person).length;
    }
    return stored + text.slice(end);
}
