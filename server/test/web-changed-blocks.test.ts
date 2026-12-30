import { describe, expect, it } from "vitest";
import { addedNeedles, isChangedBlock, MIN_MATCH_LENGTH } from "../../web/src/components/diff/changedBlocks.js";

describe("addedNeedles: the visible text of each added line", () => {
    it("drops heading marks, list markers and link syntax", () => {
        expect(addedNeedles(["## Порядок роботи", "- [ ] Перевірити доступ", "[Звіт](https://example.test) за квартал"])).toEqual([
            "порядок роботи",
            "перевірити доступ",
            "звіт за квартал",
        ]);
    });

    it("keeps an escaped character, which the block shows", () => {
        expect(addedNeedles(["Оклад = 600\\*18\\*12 і *курсив*"])).toEqual(["оклад = 600*18*12 і курсив"]);
        expect(addedNeedles(["Значок \ue02a поруч із \\*"])).toEqual(["значок \ue02a поруч із *"]);
    });

    it("leaves out lines shorter than the minimum, which would mark too many blocks", () => {
        expect(MIN_MATCH_LENGTH).toBe(4);
        expect(addedNeedles(["і", "так", "мова"])).toEqual(["мова"]);
    });
});

describe("isChangedBlock: a block is marked for an added line it is, or starts with", () => {
    const needles = ["порядок роботи", "перевірити доступ"];

    it("marks a block whose whole text is an added line, whatever the case and spacing", () => {
        expect(isChangedBlock("  Порядок   РОБОТИ ", needles)).toBe(true);
    });

    it("marks a block that starts with an added line as whole words", () => {
        expect(isChangedBlock("Перевірити доступ до папки щотижня", needles)).toBe(true);
    });

    it("does not mark a block that only has an added line in the middle", () => {
        expect(isChangedBlock("Спершу порядок роботи, потім інше", needles)).toBe(false);
    });

    it("does not mark a block that starts with part of an added word", () => {
        expect(isChangedBlock("мовами", ["мова"])).toBe(false);
        expect(isChangedBlock("мова, яка", ["мова"])).toBe(true);
    });

    it("does not mark an empty block or a block shorter than the added line", () => {
        expect(isChangedBlock("", needles)).toBe(false);
        expect(isChangedBlock("порядок", needles)).toBe(false);
    });
});
