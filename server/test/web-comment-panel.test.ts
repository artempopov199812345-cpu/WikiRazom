// @vitest-environment jsdom
/**
 * The comments panel (web/src/components/page/comments/CommentsPanel.tsx). A comment just sent appears in the list from the
 * server's answer, without a second request for the whole list (a failing second request used to hide it). While a reader
 * types, the cards are not rendered again: their props have not changed.
 */
import { MantineProvider } from "@mantine/core";
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, type CommentDto } from "../../web/src/api.js";
import type { PickedQuote } from "../../web/src/components/page/commentAnchor.js";
import { CommentsPanel } from "../../web/src/components/page/comments/CommentsPanel.js";
import { EMPTY_COMMENT_DRAFT, type CommentDraft } from "../../web/src/components/page/comments/commentDraft.js";
import { useAsync, type AsyncState } from "../../web/src/hooks.js";

// The viewer for the permission checks; nothing else of the account is read here.
vi.mock("../../web/src/components/AuthContext", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../web/src/components/AuthContext.js")>();
    return { ...actual, useMe: () => ({ id: "u-me", type: "user", name: "Тест" }) };
});

// Counts how often a card renders its author: one call per card render.
const renders = vi.hoisted(() => ({ actorName: 0 }));
vi.mock("../../web/src/components/Badges", async (importOriginal) => {
    const actual = await importOriginal<typeof import("../../web/src/components/Badges.js")>();
    return {
        ...actual,
        ActorName: (props: Parameters<typeof actual.ActorName>[0]) => {
            renders.actorName += 1;
            return createElement(actual.ActorName, props);
        },
    };
});

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const PAGE = "p1";
const originalFetch = globalThis.fetch;
let root: Root | null = null;
let container: HTMLDivElement | null = null;
let listRequests = 0;
let postedBodies: unknown[] = [];
/** Whether the list request after the send fails (a reload that goes wrong). */
let failListAfterPost = false;
let sent = false;

const comment = (id: string, body: string): CommentDto => ({
    id,
    pageId: PAGE,
    body,
    author: { type: "user", id: "u2", name: "Олег" },
    resolved: false,
    createdAt: "2026-03-01T10:00:00.000Z",
    anchor: null,
});

const created = comment("c-new", "Новий коментар");
let existing = [comment("c-old", "Перший коментар")];

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const settle = async () => {
    for (let i = 0; i < 6; i++) await new Promise<void>((done) => setTimeout(done, 0));
};

/** Stable, as the state setter of the page is. */
const ignore = () => {};

let latest: AsyncState<CommentDto[]> | null = null;

/** The panel with the state a page gives it: the comments loaded here, the draft owned by the harness, as on the page. */
function Harness() {
    const comments = useAsync(() => api.listComments(PAGE), [PAGE]);
    const [draft, setDraft] = useState<CommentDraft>(EMPTY_COMMENT_DRAFT);
    const [anchor, setAnchor] = useState<PickedQuote | null>(null);
    latest = comments;
    return createElement(CommentsPanel, {
        pageId: PAGE,
        canComment: true,
        canModerate: false,
        canRemoveAny: false,
        cardDrafts: {},
        onCardDraftsChange: ignore,
        comments,
        draft,
        onDraftChange: setDraft,
        anchor,
        onAnchorChange: setAnchor,
    });
}

if (!window.matchMedia) {
    window.matchMedia = (query: string) =>
        ({
            matches: false,
            media: query,
            onchange: null,
            addListener: () => {},
            removeListener: () => {},
            addEventListener: () => {},
            removeEventListener: () => {},
            dispatchEvent: () => false,
        }) as MediaQueryList;
}
if (!("ResizeObserver" in globalThis)) {
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = class {
        observe() {}
        unobserve() {}
        disconnect() {}
    };
}
if (!("fonts" in document)) {
    Object.defineProperty(document, "fonts", { configurable: true, value: { addEventListener: () => {}, removeEventListener: () => {} } });
}

beforeEach(async () => {
    listRequests = 0;
    postedBodies = [];
    failListAfterPost = false;
    sent = false;
    existing = [comment("c-old", "Перший коментар")];
    renders.actorName = 0;
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        const path = new URL(input, "https://wiki.example").pathname;
        if (path === `/api/pages/${PAGE}/comments/count`) return json(200, { count: sent ? 2 : 1 });
        if (path === `/api/pages/${PAGE}/comments` && method === "GET") {
            listRequests += 1;
            if (sent && failListAfterPost) return json(500, { error: { code: "internal", message: "Збій" } });
            return json(200, sent ? [...existing, created] : existing);
        }
        if (path === `/api/pages/${PAGE}/comments` && method === "POST") {
            postedBodies.push(JSON.parse(String(init?.body)));
            sent = true;
            return json(201, created);
        }
        return json(404, { error: { code: "not_found", message: "Немає" } });
    }) as unknown as typeof fetch;

    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await act(async () => {
        root!.render(createElement(MantineProvider, null, createElement(Harness)));
        await settle();
    });
});

afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    container?.remove();
    root = null;
    container = null;
    globalThis.fetch = originalFetch;
});

/** Types into the composer the way a reader does: the value is set and an input event goes out. */
async function type(text: string) {
    const field = container!.querySelector<HTMLTextAreaElement>('textarea[aria-label="Текст коментаря"]');
    if (!field) throw new Error("no composer");
    const setValue = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
    await act(async () => {
        setValue.call(field, text);
        field.dispatchEvent(new Event("input", { bubbles: true }));
        await settle();
    });
}

async function send() {
    const button = [...container!.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === "Надіслати");
    if (!button) throw new Error("no send button");
    await act(async () => {
        button.click();
        await settle();
    });
}

const bodies = () => [...container!.querySelectorAll(".comment-card-body")].map((node) => node.textContent);

describe("CommentsPanel: a comment sent from the panel", () => {
    it("appears in the list from the server's answer, without loading the whole list again", async () => {
        expect(bodies()).toEqual(["Перший коментар"]);
        expect(listRequests).toBe(1);

        await type("Новий коментар");
        await send();

        expect(postedBodies).toEqual([{ body: "Новий коментар" }]);
        expect(bodies()).toEqual(["Перший коментар", "Новий коментар"]);
        expect(listRequests).toBe(1);
    });

    it("still shows the comment when a reload of the list would have failed", async () => {
        failListAfterPost = true;
        await type("Новий коментар");
        await send();

        expect(listRequests).toBe(1);
        expect(bodies()).toContain("Новий коментар");
        expect(container!.querySelector(".mantine-Alert-root")).toBeNull();
    });

    it("does not add a comment twice when the server answers with a comment that is already listed", async () => {
        await type("Новий коментар");
        await send();
        // A second send whose answer carries the same id (the first answer was delivered twice): the list keeps one copy.
        await type("Новий коментар");
        await send();

        expect(postedBodies).toHaveLength(2);
        expect(bodies().filter((text) => text === "Новий коментар")).toHaveLength(1);
    });
});

describe("CommentsPanel: typing in the composer", () => {
    it("does not render the cards again while the draft changes", async () => {
        expect(renders.actorName).toBe(1);

        await type("Ч");
        await type("Чи");
        await type("Чи варто");

        expect(renders.actorName).toBe(1);
        expect(container!.querySelector<HTMLTextAreaElement>('textarea[aria-label="Текст коментаря"]')!.value).toBe("Чи варто");
    });
});
