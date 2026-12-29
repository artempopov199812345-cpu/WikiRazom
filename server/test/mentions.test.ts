/** Mentions of people: the stored link, what an author types and sees instead of it, and whom the list offers. */
import { describe, expect, it } from "vitest";
import { mentionedPerson, splitMentions } from "../src/content/mentions.js";
import { normalizeMarkdown } from "../src/markdown.js";
import { editMentions, matchPeople, mentionQuery, readMentions, writeMentions } from "../../web/src/mentionText.js";

const olena = { id: "u1", name: "Олена Коваль" };
const oleh = { id: "u2", name: "Олег Коваль" };
const namesake = { id: "u3", name: "Олена Коваль" };

describe("the stored form", () => {
    it("survives a save of the page", async () => {
        const text = "Питання до [@Олена Коваль](/u/u1), [@O'Neil-Smith](/u/a_b-c).";
        expect(await normalizeMarkdown(text)).toBe(text);
    });

    it("is read among other links and brackets", () => {
        expect(splitMentions("Ось [@Олена Коваль](/u/u1) і [сторінка](/p/u1) [@x](/p/y) [@")).toEqual(["Ось ", olena, " і [сторінка](/p/u1) [@x](/p/y) [@"]);
        expect(splitMentions("[@A \\[B\\]](/u/u9)")).toEqual([{ id: "u9", name: "A [B]" }]);
        expect(splitMentions("")).toEqual([]);
        expect([mentionedPerson("/u/u1"), mentionedPerson("/p/u1"), mentionedPerson("/u/u1/x"), mentionedPerson(null)]).toEqual(["u1", undefined, undefined, undefined]);
    });

    it("is read in linear time", () => {
        const started = performance.now();
        splitMentions("[@".repeat(50_000));
        expect(performance.now() - started).toBeLessThan(1500);
    });
});

describe("the text its author edits", () => {
    it("has names in place of links and turns back into the same text", () => {
        const body = "[@Олена Коваль](/u/u1), [@Олена Коваль](/u/u3) і [@A \\[B\\]](/u/u9)!";
        expect(readMentions(body)).toEqual({ text: "@Олена Коваль, @Олена Коваль і @A [B]!", people: [{ ...olena, at: 0 }, { ...namesake, at: 15 }, { id: "u9", name: "A [B]", at: 31 }] });
        expect(writeMentions(readMentions(body))).toBe(body);
    });

    it("keeps a mention next to any character", () => {
        for (const body of ["[@Іван](/u/1)/[@Олена](/u/2)", "до/[@Олена](/u/u1)у", "[[@Олена Коваль](/u/u1)] глянь"]) expect(writeMentions(readMentions(body))).toBe(body);
    });

    it("moves the mentions with the edits around them", () => {
        const before = readMentions("Глянь, [@Олена Коваль](/u/u1), і [@Олег Коваль](/u/u2).");
        const text = before.text.replace("Глянь", "Будь ласка, глянь").replace(", і", " та");
        const first = editMentions(before, before.text.replace("Глянь", "Будь ласка, глянь"));
        expect(writeMentions(editMentions(first, text))).toBe("Будь ласка, глянь, [@Олена Коваль](/u/u1) та [@Олег Коваль](/u/u2).");
    });

    it("mentions only a person chosen from the list", () => {
        expect(writeMentions(editMentions({ text: "@Олена Ковал" }, "@Олена Коваль"))).toBe("@Олена Коваль");
        expect(writeMentions(editMentions({ text: "Ось @ол" }, "Ось @Олена Коваль ", olena))).toBe("Ось [@Олена Коваль](/u/u1) ");
        expect(writeMentions(editMentions({ text: "@Олена Коваль" }, "@Олена Коваль ", olena))).toBe("[@Олена Коваль](/u/u1) ");
    });

    it("drops a mention whose name was broken and takes it back with the name", () => {
        const whole = readMentions("[@Олена Коваль](/u/u1) глянь");
        const broken = editMentions(whole, "@Олена Ковал глянь");
        expect(writeMentions(broken)).toBe("@Олена Ковал глянь");
        expect(writeMentions(editMentions(broken, "@Олена Коваль глянь"))).toBe("[@Олена Коваль](/u/u1) глянь");
        const moved = editMentions(editMentions(whole, " глянь"), " глянь @Олена Коваль");
        expect(writeMentions(moved)).toBe(" глянь [@Олена Коваль](/u/u1)");
    });

    it("tells namesakes apart by their places", () => {
        const both = editMentions(readMentions("[@Олена Коваль](/u/u1) і "), "@Олена Коваль і @Олена Коваль ", namesake);
        expect(writeMentions(both)).toBe("[@Олена Коваль](/u/u1) і [@Олена Коваль](/u/u3) ");
        expect(writeMentions(editMentions(both, " і @Олена Коваль "))).toBe(" і [@Олена Коваль](/u/u3) ");
    });
});

describe("the list", () => {
    it("opens after @ at the start of a word, not in an email address", () => {
        const at = (text: string) => mentionQuery(text, text.length);
        expect(at("@")).toEqual({ start: 0, query: "" });
        expect(at("Привіт, @Олена Ков")).toEqual({ start: 8, query: "Олена Ков" });
        expect(at("(@о")).toEqual({ start: 1, query: "о" });
        for (const closed of ["mail@ta", "@Олена Коваль ", "@а б в г", "Олена"]) expect(at(closed)).toBeNull();
        expect(mentionQuery("@Ол далі", 3)).toEqual({ start: 0, query: "Ол" });
    });

    it("finds people by the starts of their names in any order", () => {
        expect(matchPeople([olena, oleh], "ков оле")).toEqual([olena, oleh]);
        expect(matchPeople([olena, oleh], "ОЛЕГ")).toEqual([oleh]);
        expect(matchPeople([olena, oleh], "валь")).toEqual([]);
    });
});
