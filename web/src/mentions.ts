/** Mentions of people in the interface: the text side is in mentionText.ts, the stored form in server/src/content/mentions.ts. */
import type { Person } from "../../server/src/content/mentions.js";
import { api } from "./api";

export { mentionedPerson, type Person, personHref, splitMentions } from "../../server/src/content/mentions.js";
export * from "./mentionText";

const PEOPLE_TTL_MS = 5 * 60_000;

let people: { at: number; list: Promise<Person[]> } | null = null;

/** Everyone who can be mentioned. Asked once in a while, not on every "@"; a failed request is not kept. */
export function loadPeople(): Promise<Person[]> {
    if (!people || Date.now() - people.at > PEOPLE_TTL_MS) {
        const entry = { at: Date.now(), list: api.directory().then(({ users }) => users) };
        people = entry;
        entry.list.catch(() => {
            if (people === entry) people = null;
        });
    }
    return people.list;
}
