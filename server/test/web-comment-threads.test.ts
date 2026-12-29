// @vitest-environment jsdom
/** Replies, edits, deletion and mentions in the comments panel. */
import { MantineProvider } from "@mantine/core";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, type CommentDto } from "../../web/src/api.js";
import { CommentsPanel } from "../../web/src/components/page/comments/CommentsPanel.js";
import { type CardDrafts, EMPTY_COMMENT_DRAFT } from "../../web/src/components/page/comments/commentDraft.js";
import { useAsync } from "../../web/src/hooks.js";
import { installMantineDom } from "./helpers/mantine-dom.js";

vi.mock("../../web/src/components/AuthContext.js", () => ({ useMe: () => ({ id: "me", type: "user", name: "Я" }) }));

installMantineDom();
Element.prototype.scrollIntoView ??= () => {};
if (!("fonts" in document)) Object.defineProperty(document, "fonts", { configurable: true, value: { addEventListener: () => {}, removeEventListener: () => {} } });

const comment = (id: string, by: string, extra: Partial<CommentDto> = {}): CommentDto => ({
    id,
    pageId: "p",
    body: `Текст ${id}`,
    author: { type: "user", id: by, name: by },
    resolved: false,
    createdAt: "2026-03-01T10:00:00.000Z",
    ...extra,
});

const originalFetch = globalThis.fetch;
let comments: CommentDto[];
let sent: { method: string; path: string; body: Record<string, unknown> | null }[];
let failing = false;
let toggle = () => {};
/** Holds the answer to a change back until called. */
let release: (() => void) | null = null;
let holding = false;
let root: Root;
let container: HTMLDivElement;

const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 20))));
const card = (id: string) => container.querySelector<HTMLElement>(`[data-comment-id=${id}]`)!;
const actions = (id: string) => [...card(id).querySelectorAll(".comment-card-actions button")].map((button) => button.textContent);
const press = async (scope: ParentNode, text: string) => {
    await act(async () => [...scope.querySelectorAll("button")].find((button) => button.textContent === text)!.click());
    await settle();
};
const type = async (field: HTMLTextAreaElement, value: string) => {
    await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, value);
        field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle();
};
const key = (field: HTMLElement, code: string, init: KeyboardEventInit = {}) =>
    act(async () => void field.dispatchEvent(new KeyboardEvent("keydown", { key: code, code, bubbles: true, cancelable: true, ...init })));

function Harness({ canComment, canRemoveAny, linkedId }: { canComment: boolean; canRemoveAny: boolean; linkedId?: string }) {
    const list = useAsync(() => api.listComments("p"), []);
    const [draft, onDraftChange] = useState(EMPTY_COMMENT_DRAFT);
    const [cardDrafts, onCardDraftsChange] = useState<CardDrafts>({});
    const [opened, setOpened] = useState(true);
    toggle = () => setOpened((value) => !value);
    return opened && createElement(CommentsPanel, { cardDrafts, onCardDraftsChange, pageId: "p", canComment, canModerate: false, canRemoveAny, comments: list, draft, onDraftChange, anchor: null, onAnchorChange: () => {}, linkedId });
}
const show = async (rights: Parameters<typeof Harness>[0] = { canComment: true, canRemoveAny: false }) => {
    await act(async () => root.render(createElement(MantineProvider, { env: "test" }, createElement(Harness, rights))));
    await settle();
};

beforeEach(() => {
    comments = [comment("a", "me"), comment("b", "олег"), comment("a1", "олег", { parentId: "a" }), comment("b1", "me", { parentId: "b", editedAt: "2026-03-02T10:00:00.000Z" })];
    sent = [];
    failing = false;
    holding = false;
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
        const path = new URL(input, "https://wiki.example").pathname.replace(/^\/api/, "");
        const method = init?.method ?? "GET";
        const reply = (body: unknown, status = 200) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
        if (path === "/directory") return reply({ users: [{ id: "u1", name: "Олена Коваль" }, { id: "u2", name: "Олег Гай" }], agents: [], groups: [] });
        if (method === "GET") return reply(comments);
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        sent.push({ method, path, body });
        if (holding) await new Promise<void>((done) => (release = done));
        if (failing) return reply({ error: { code: "internal", message: "Збій" } }, 500);
        if (method === "DELETE") return reply(null, 204);
        if (method === "PATCH") return reply({ ...comments.find(({ id }) => path.endsWith(`/${id}`)), ...body, editedAt: "2026-03-03T10:00:00.000Z" });
        return reply(comment("new", "me", body), 201);
    }) as unknown as typeof fetch;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    globalThis.fetch = originalFetch;
});

describe("CommentsPanel threads", () => {
    it("shows replies under what they answer, and an edited comment as such", async () => {
        await show();
        expect([...container.querySelectorAll("[data-comment-id]")].map((element) => element.getAttribute("data-comment-id"))).toEqual(["a", "a1", "b", "b1"]);
        expect(card("a1").closest(".comment-replies")).not.toBeNull();
        expect(card("b1").textContent).toContain("змінено");
        expect(card("a1").textContent).not.toContain("змінено");
    });

    it("shows a resolved thread when a link leads to it or to a reply in it, and hides it otherwise", async () => {
        comments = [comment("a", "me", { resolved: true }), comment("a1", "олег", { parentId: "a" }), comment("b", "me")];
        const isUnfolded = () => container.querySelector(".comment-resolved-toggle")?.getAttribute("aria-expanded") === "true";
        await show();
        expect([card("a"), isUnfolded()]).toEqual([null, false]);
        await show({ canComment: true, canRemoveAny: false, linkedId: "b" });
        expect(card("a")).toBeNull();
        await show({ canComment: true, canRemoveAny: false, linkedId: "a1" });
        expect([Boolean(card("a")), Boolean(card("a1")), isUnfolded()]).toEqual([true, true, true]);
    });

    it("offers each action to those who may take it", async () => {
        await show();
        expect(actions("a")).toEqual(["Відповісти", "Вирішити", "Змінити"]);
        expect(actions("a1")).toEqual([]);
        expect(actions("b")).toEqual(["Відповісти"]);
        expect(actions("b1")).toEqual(["Змінити", "Видалити"]);
        await show({ canComment: false, canRemoveAny: true });
        expect(actions("a")).toEqual(["Вирішити", "Видалити"]);
        expect(actions("a1")).toEqual(["Видалити"]);
    });

    it("sends a reply and puts it into the thread; a failed one stays in the card", async () => {
        await show();
        await press(card("b"), "Відповісти");
        const field = card("b").querySelector("textarea")!;
        await type(field, "Згода");
        failing = true;
        await press(card("b"), "Відповісти");
        expect(card("b").querySelector("textarea")!.value).toBe("Згода");
        failing = false;
        await press(card("b"), "Відповісти");
        expect(sent.at(-1)).toEqual({ method: "POST", path: "/pages/p/comments", body: { body: "Згода", parentId: "b" } });
        expect(card("new").closest(".comment-replies")!.contains(card("b1"))).toBe(true);
        expect(card("b").querySelector("textarea")).toBeNull();
    });

    it("keeps an unsent reply when the thread changes and when the panel closes", async () => {
        await show({ canComment: true, canRemoveAny: true });
        await press(card("a"), "Відповісти");
        await type(card("a").querySelector("textarea")!, "Чернетка");
        await press(card("a1"), "Видалити");
        await press(document.querySelector("[role=dialog]")!, "Видалити");
        expect(container.querySelector("[data-comment-id=a1]")).toBeNull();
        expect(card("a").querySelector("textarea")!.value).toBe("Чернетка");
        await act(async () => toggle());
        await act(async () => toggle());
        await settle();
        expect(card("a").querySelector("textarea")!.value).toBe("Чернетка");
    });

    it("keeps what was typed while a reply was being sent", async () => {
        await show();
        await press(card("b"), "Відповісти");
        const field = card("b").querySelector("textarea")!;
        await type(field, "Згода");
        holding = true;
        await key(field, "Enter", { ctrlKey: true });
        await type(field, "Згода, і ще одне");
        await act(async () => release!());
        await settle();
        expect(card("new").textContent).toContain("Згода");
        expect(card("b").querySelector("textarea")!.value).toBe("Згода, і ще одне");
    });

    it("says when a text is too long only because of its mentions, and does not send it", async () => {
        comments[3].body = `[@Олена Коваль](/u/u1) ${"ї".repeat(4950)}`;
        await show();
        await press(card("b1"), "Змінити");
        await type(card("b1").querySelector("textarea")!, `@Олена Коваль ${"ї".repeat(4980)}`);
        expect(card("b1").textContent).toContain("Задовго: 5003 з 5000");
        await press(card("b1"), "Зберегти");
        await key(card("b1").querySelector("textarea")!, "Enter", { ctrlKey: true });
        await settle();
        expect(sent).toEqual([]);
    });

    it("edits a comment with its mentions as names", async () => {
        comments[3].body = "Питання до [@Олена Коваль](/u/u1)";
        await show();
        expect(card("b1").querySelector(".mention")!.textContent).toBe("@Олена Коваль");
        await press(card("b1"), "Змінити");
        const field = card("b1").querySelector("textarea")!;
        expect(field.value).toBe("Питання до @Олена Коваль");
        await type(field, "Термінове питання до @Олена Коваль");
        await press(card("b1"), "Зберегти");
        expect(sent).toEqual([{ method: "PATCH", path: "/comments/b1", body: { body: "Термінове питання до [@Олена Коваль](/u/u1)" } }]);
        expect(card("b1").textContent).toContain("Термінове питання до @Олена Коваль");
    });

    it("deletes a comment with its replies after a confirmation", async () => {
        await show({ canComment: true, canRemoveAny: true });
        await press(card("a"), "Видалити");
        expect(sent).toEqual([]);
        const dialog = document.querySelector("[role=dialog]")!;
        expect(dialog.textContent).toContain("разом із відповідями");
        await press(dialog, "Видалити");
        expect(sent).toEqual([{ method: "DELETE", path: "/comments/a", body: null }]);
        expect(container.querySelectorAll("[data-comment-id]")).toHaveLength(2);
    });
});

describe("mentions in the composer", () => {
    const composer = () => container.querySelector<HTMLTextAreaElement>(".comments-composer-wrap textarea")!;
    const offered = () => [...document.querySelectorAll("[role=option]")].map((option) => option.textContent);

    it("offers people after @, puts the chosen name into the text and stores a link", async () => {
        await show();
        await type(composer(), "Глянь, @ол");
        expect(offered()).toEqual(["Олена Коваль", "Олег Гай"]);
        await key(composer(), "ArrowDown");
        await key(composer(), "Enter", { ctrlKey: true });
        await settle();
        expect(sent).toEqual([]);
        expect(composer().value).toBe("Глянь, @Олег Гай ");
        expect(offered()).toEqual([]);
        await key(composer(), "Enter", { ctrlKey: true });
        await settle();
        expect(sent.map(({ body }) => body)).toEqual([{ body: "Глянь, [@Олег Гай](/u/u2)" }]);
        expect(composer().value).toBe("");
    });
});
