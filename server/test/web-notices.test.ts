// @vitest-environment jsdom
/**
 * Notifications in the browser: the count on the bell and when it is asked for, the list and what following a row does, the
 * choice of mail, what administrators see of mail, links to a comment, and following a page.
 */
import { MantineProvider } from "@mantine/core";
import { act, createElement, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { Link, MemoryRouter, useLocation } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CommentDto, NotificationDto } from "../../web/src/api.js";
import { MailState } from "../../web/src/components/admin/settings/MailState.js";
import { NoticeBell } from "../../web/src/components/notices/NoticeBell.js";
import { useNoticeVisit } from "../../web/src/components/notices/useNoticeVisit.js";
import { useWatching } from "../../web/src/components/notices/useWatching.js";
import { useLinkedComment } from "../../web/src/components/page/comments/useLinkedComment.js";
import { useAsync } from "../../web/src/hooks.js";
import { readNotices, refreshUnread, resetUnread, UNREAD_POLL_MS, useUnread, useUnreadPolling } from "../../web/src/notices.js";
import { NotificationsPage } from "../../web/src/pages/NotificationsPage.js";
import { installMantineDom } from "./helpers/mantine-dom.js";

installMantineDom();

const ORIGIN = "https://wiki.example";
const originalFetch = globalThis.fetch;
type Answer = unknown | Response | Promise<Response>;
let answers: Record<string, (body: unknown, search: URLSearchParams) => Answer>;
let requests: string[];
let root: Root | null = null;
let container: HTMLDivElement;
let place = "";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const failed = () => json(500, { error: { code: "boom", message: "Збій" } });
const settle = async () => {
    for (let i = 0; i < 5; i++) await new Promise<void>((done) => setTimeout(done, 0));
};
const asked = (what: string) => requests.filter((request) => request.startsWith(what)).length;

const notice = (id: string, over: Partial<NotificationDto> = {}): NotificationDto => ({
    id,
    kind: "mention",
    at: "2026-12-29T08:00:00.000Z",
    read: false,
    changes: 1,
    actor: { type: "user", id: "u2", name: "Олена" },
    title: `Сторінка ${id}`,
    icon: "",
    pageId: `p-${id}`,
    spaceName: "Простір",
    commentId: null,
    proposalId: null,
    excerpt: "",
    ...over,
});

function Place() {
    const { pathname, search } = useLocation();
    place = pathname + search;
    return null;
}

async function mount(node: ReactNode, at = "/") {
    root = createRoot(container);
    await act(async () => {
        root!.render(createElement(MantineProvider, { env: "test" }, createElement(MemoryRouter, { initialEntries: [at] }, createElement(Place), node)));
        await settle();
    });
}

const find = (selector: string, text: string): HTMLElement => {
    const found = [...document.querySelectorAll<HTMLElement>(selector)].find((element) => element.textContent?.includes(text));
    if (!found) throw new Error(`немає ${selector} «${text}»: ${document.body.textContent}`);
    return found;
};
async function click(element: HTMLElement) {
    await act(async () => {
        element.click();
        await settle();
    });
}

beforeEach(() => {
    requests = [];
    answers = { "GET /api/notifications/count": () => ({ unread: 3 }) };
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
        const url = new URL(input, ORIGIN);
        const key = `${init?.method ?? "GET"} ${url.pathname}`;
        const body = init?.body ? JSON.parse(String(init.body)) : undefined;
        requests.push(`${key}${url.search}${body ? ` ${JSON.stringify(body)}` : ""}`);
        const answer = answers[key]?.(body, url.searchParams);
        if (answer === undefined) return json(404, { error: { code: "not_found", message: "Немає" } });
        if (answer instanceof Response || answer instanceof Promise) return answer;
        return answer === null ? new Response(null, { status: 204 }) : json(200, answer);
    }) as unknown as typeof fetch;
    container = document.createElement("div");
    document.body.appendChild(container);
    resetUnread();
});

afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    root = null;
    document.body.replaceChildren();
    globalThis.fetch = originalFetch;
    vi.useRealTimers();
});

describe("the unread count", () => {
    const Count = () => createElement("output", null, String(useUnread()));
    const shown = () => container.querySelector("output")!.textContent;

    it("drops an answer that a newer request, or another account, has overtaken", async () => {
        await mount(createElement(Count));
        let answerLate!: (response: Response) => void;
        answers["GET /api/notifications/count"] = () => new Promise<Response>((done) => (answerLate = done));
        answers["POST /api/notifications/read"] = () => ({ unread: 1 });
        await act(async () => {
            const late = refreshUnread();
            await readNotices({ ids: ["x"] });
            answerLate(json(200, { unread: 9 }));
            await late;
        });
        expect(shown()).toBe("1");
        await act(async () => {
            const late = refreshUnread();
            resetUnread();
            answerLate(json(200, { unread: 9 }));
            await late;
        });
        expect(shown()).toBe("0");
    });

    it("keeps the number when the request fails", async () => {
        await mount(createElement(Count));
        await act(refreshUnread);
        answers["GET /api/notifications/count"] = failed;
        await act(refreshUnread);
        expect(shown()).toBe("3");
    });

    it("is asked for every minute while the tab is visible, and when it comes back", async () => {
        vi.useFakeTimers();
        const Polling = () => (useUnreadPolling(), null);
        const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
        root = createRoot(container);
        act(() => root!.render(createElement(Polling)));
        expect(asked("GET /api/notifications/count")).toBe(1);
        vi.advanceTimersByTime(UNREAD_POLL_MS);
        expect(asked("GET /api/notifications/count")).toBe(2);
        visibility.mockReturnValue("hidden");
        vi.advanceTimersByTime(5 * UNREAD_POLL_MS);
        expect(asked("GET /api/notifications/count")).toBe(2);
        visibility.mockReturnValue("visible");
        document.dispatchEvent(new Event("visibilitychange"));
        expect(asked("GET /api/notifications/count")).toBe(3);
        act(() => root!.unmount());
        root = null;
        vi.advanceTimersByTime(5 * UNREAD_POLL_MS);
        expect(asked("GET /api/notifications/count")).toBe(3);
        visibility.mockRestore();
    });
});

describe("the bell", () => {
    it("shows the count, opens the list, and following a row reads it and goes there", async () => {
        answers["GET /api/notifications"] = () => ({ items: [notice("a", { commentId: "c1", excerpt: "Глянь" }), notice("b", { read: true, kind: "update", changes: 4 })], next: null });
        answers["POST /api/notifications/read"] = () => ({ unread: 2 });
        await mount(createElement(NoticeBell));
        await act(refreshUnread);
        const bell = container.querySelector<HTMLElement>('button[aria-label="Сповіщення, непрочитаних: 3"]')!;
        expect(bell.textContent).toBe("3");
        expect(asked("GET /api/notifications?")).toBe(0);
        await click(bell);
        const rows = [...document.querySelectorAll(".notice-row")].map((row) => row.textContent);
        expect(rows[0]).toContain("Олена згадує васСторінка aГляньПростір");
        expect(rows[1]).toContain("Олена змінює сторінку (змін: 4)");
        await click(find("a", "Сторінка a"));
        expect(place).toBe("/p/p-a?comment=c1");
        expect(requests).toContain('POST /api/notifications/read {"ids":["a"]}');
        expect(container.querySelector("button")!.textContent).toBe("2");
    });

    it("does not ask to read what is read already", async () => {
        answers["GET /api/notifications"] = () => ({ items: [notice("b", { read: true, proposalId: "r1", kind: "proposal_accepted" })], next: null });
        await mount(createElement(NoticeBell));
        await click(container.querySelector("button")!);
        await click(find("a", "Сторінка b"));
        expect([place, asked("POST")]).toEqual(["/proposals/r1", 0]);
    });

    it("says 99+ for a full count, and is a link where the list has no room", async () => {
        answers["GET /api/notifications/count"] = () => ({ unread: 100 });
        await mount(createElement(NoticeBell, { asLink: true }));
        await act(refreshUnread);
        const bell = container.querySelector("a")!;
        expect([bell.textContent, bell.getAttribute("href")]).toEqual(["99+", "/notifications"]);
    });
});

describe("the notifications page", () => {
    beforeEach(() => {
        answers["GET /api/notifications/mail"] = () => ({ mail: "personal", available: true });
    });

    it("loads further pages without repeating a row, and reads everything at once", async () => {
        answers["GET /api/notifications"] = (_body, search) => (search.get("cursor") === "next" ? { items: [notice("b"), notice("c")], next: null } : { items: [notice("a"), notice("b")], next: "next" });
        answers["POST /api/notifications/read"] = () => ({ unread: 0 });
        await mount(createElement(NotificationsPage));
        await click(find("button", "Показати ще"));
        expect([...document.querySelectorAll(".notice-title")].map((title) => title.textContent)).toEqual(["Сторінка a", "Сторінка b", "Сторінка c"]);
        expect(document.body.textContent).not.toContain("Показати ще");
        expect(document.querySelectorAll(".is-unread")).toHaveLength(3);
        await click(find("button", "Прочитати все"));
        expect(requests).toContain('POST /api/notifications/read {"until":"2026-12-29T08:00:00.000Z"}');
        expect(document.querySelectorAll(".is-unread")).toHaveLength(0);
    });

    it("shows what has come since the list was loaded instead of reading it unseen", async () => {
        let items: NotificationDto[] = [];
        answers["GET /api/notifications"] = () => ({ items, next: null });
        answers["POST /api/notifications/read"] = () => ({ unread: 1 });
        await mount(createElement(NotificationsPage));
        await act(refreshUnread);
        items = [notice("a")];
        await click(find("button", "Прочитати все"));
        expect([asked("POST"), document.querySelectorAll(".is-unread").length]).toEqual([0, 1]);
        items = [notice("b", { at: "2026-12-29T09:00:00.000Z" }), notice("a", { read: true })];
        await click(find("button", "Прочитати все"));
        expect([...document.querySelectorAll(".notice-row")].map((row) => row.classList.contains("is-unread"))).toEqual([true, false]);
    });

    it("leaves the rows unread when the server refuses to read them", async () => {
        answers["GET /api/notifications"] = () => ({ items: [notice("a")], next: null });
        answers["POST /api/notifications/read"] = failed;
        await mount(createElement(NotificationsPage));
        await click(find("button", "Прочитати все"));
        expect(document.querySelectorAll(".is-unread")).toHaveLength(1);
    });

    it("changes what is mailed, and goes back when it cannot be saved", async () => {
        answers["GET /api/notifications"] = () => ({ items: [], next: null });
        answers["PUT /api/notifications/mail"] = () => null;
        await mount(createElement(NotificationsPage));
        const chosen = () => container.querySelector<HTMLInputElement>('input[type="radio"]:checked')!.value;
        expect(chosen()).toBe("personal");
        await click(container.querySelector<HTMLElement>('input[value="all"]')!);
        expect(requests).toContain('PUT /api/notifications/mail {"mail":"all"}');
        expect(chosen()).toBe("all");
        answers["PUT /api/notifications/mail"] = failed;
        await click(container.querySelector<HTMLElement>('input[value="off"]')!);
        expect(chosen()).toBe("all");
    });

    it("offers no choice of mail while the wiki sends none", async () => {
        answers["GET /api/notifications"] = () => ({ items: [], next: null });
        answers["GET /api/notifications/mail"] = () => ({ mail: "personal", available: false });
        await mount(createElement(NotificationsPage));
        expect(container.textContent).toContain("Сповіщень немає");
        expect([container.querySelector('input[type="radio"]'), container.textContent?.includes("Листи")]).toEqual([null, false]);
    });
});

describe("mail in the settings", () => {
    const show = async (enabled: boolean, status: unknown, after = 0) => {
        answers["GET /api/admin/settings/mail"] = () => status;
        await mount(createElement(MailState, { enabled, labelOf: (key: string) => `<${key}>`, after: [after] }));
        return container.textContent;
    };
    const failure = { at: "2026-12-29T08:00:00.000Z", reason: "SMTP-сервер відмовив", code: "STARTTLS 502" };

    it("says that mail is optional and what to fill in", async () => {
        const text = await show(false, { missing: ["a", "b"], failure });
        expect(text).toContain("сповіщення є на дзвіночку");
        expect(text).toContain("заповніть: <a>, <b>.");
        expect(text).not.toContain("не надіслано");
    });

    it("asks to turn it on when everything is filled in", async () => {
        expect(await show(false, { missing: [], failure: null })).toContain("ввімкніть");
    });

    it("is silent while mail works, and names the reason when it does not", async () => {
        await show(true, { missing: [], failure: null });
        expect([asked("GET /api/admin/settings/mail"), container.querySelector("[role=alert]")]).toEqual([1, null]);
        await act(async () => root!.unmount());
        const text = await show(true, { missing: [], failure });
        expect(text).toContain("Останній лист не надіслано");
        expect(text).toContain("SMTP-сервер відмовив (STARTTLS 502)");
    });
});

describe("a notification of the page on screen", () => {
    function Screen({ onReload }: { onReload: () => void }) {
        const [isReady, setReady] = useState(true);
        useNoticeVisit(isReady, onReload);
        return createElement(
            "div",
            null,
            createElement("button", { onClick: () => setReady((ready) => !ready) }, "правка"),
            createElement(Link, { to: "/p/x", state: { notice: true } }, "сповіщення"),
            createElement(Link, { to: "/p/x" }, "звичайне"),
        );
    }

    it("reloads the page once; while it is being edited, after the editing", async () => {
        const reload = vi.fn();
        await mount(createElement(Screen, { onReload: reload }), "/p/x");
        await click(find("a", "звичайне"));
        expect(reload).toHaveBeenCalledTimes(0);
        await click(find("a", "сповіщення"));
        expect(reload).toHaveBeenCalledTimes(1);
        await click(find("button", "правка"));
        await click(find("a", "сповіщення"));
        expect(reload).toHaveBeenCalledTimes(1);
        await click(find("button", "правка"));
        expect(reload).toHaveBeenCalledTimes(2);
    });
});

describe("a link to a comment", () => {
    const comment = (id: string) => ({ id }) as CommentDto;
    let revealed: string[];
    let isReady = true;

    function Screen() {
        const comments = useAsync(async () => {
            const response = await fetch("/api/comments");
            if (!response.ok) throw new Error("Збій");
            return (await response.json()) as CommentDto[];
        }, []);
        const linked = useLinkedComment(comments, { ready: isReady, delayMs: 0, reveal: (id) => void revealed.push(id) });
        return createElement("div", null, createElement("output", null, linked ?? ""), createElement(Link, { to: "/p/x?comment=c2" }, "ще раз"));
    }

    beforeEach(() => {
        revealed = [];
        isReady = true;
        answers["POST /api/notifications/read"] = () => ({ unread: 0 });
    });

    it("shows the comment, reads what was told of it and leaves the address", async () => {
        answers["GET /api/comments"] = () => [comment("c1")];
        await mount(createElement(Screen), "/p/x?comment=c1");
        await vi.waitFor(() => expect(revealed).toEqual(["c1"]));
        expect([place, asked("GET /api/comments")]).toEqual(["/p/x", 1]);
        expect(requests).toContain('POST /api/notifications/read {"commentId":"c1"}');
        expect(container.querySelector("output")!.textContent).toBe("c1");
    });

    it("loads the list again for a comment newer than it", async () => {
        answers["GET /api/comments"] = () => (asked("GET /api/comments") > 1 ? [comment("c1"), comment("c2")] : [comment("c1")]);
        await mount(createElement(Screen), "/p/x?comment=c2");
        await vi.waitFor(() => expect(revealed).toEqual(["c2"]));
        expect([place, asked("GET /api/comments")]).toEqual(["/p/x", 2]);
    });

    it("gives up on a deleted comment after one more look", async () => {
        answers["GET /api/comments"] = () => [comment("c1")];
        await mount(createElement(Screen), "/p/x?comment=gone");
        expect([revealed, place, asked("GET /api/comments")]).toEqual([[], "/p/x", 2]);
    });

    it("keeps the link and the unread state when the list cannot be loaded again", async () => {
        answers["GET /api/comments"] = () => (asked("GET /api/comments") > 1 ? failed() : [comment("c1")]);
        await mount(createElement(Screen), "/p/x?comment=c2");
        expect([revealed, place, asked("POST")]).toEqual([[], "/p/x?comment=c2", 0]);
        await click(find("a", "ще раз"));
        expect([asked("GET /api/comments"), asked("POST")]).toEqual([3, 0]);
        answers["GET /api/comments"] = () => [comment("c1"), comment("c2")];
        await click(find("a", "ще раз"));
        await vi.waitFor(() => expect(revealed).toEqual(["c2"]));
        expect(place).toBe("/p/x");
    });

    it("waits while the page is being edited", async () => {
        isReady = false;
        answers["GET /api/comments"] = () => [comment("c1")];
        await mount(createElement(Screen), "/p/x?comment=c1");
        expect([revealed, place]).toEqual([[], "/p/x?comment=c1"]);
    });
});

describe("following", () => {
    function Follow({ activity }: { activity: number }) {
        const { state, toggle } = useWatching({ type: "page", id: "p1" }, activity);
        return createElement("button", { onClick: () => void toggle() }, String(state));
    }

    it("switches, keeps its state when the server refuses, and asks again after the person takes part", async () => {
        let isWatching = false;
        answers["GET /api/pages/p1/watch"] = () => ({ watching: isWatching });
        answers["PUT /api/pages/p1/watch"] = () => ({ watching: true });
        answers["DELETE /api/pages/p1/watch"] = failed;
        await mount(createElement(Follow, { activity: 1 }));
        const button = container.querySelector("button")!;
        expect(button.textContent).toBe("false");
        await click(button);
        expect(button.textContent).toBe("true");
        await click(button);
        expect([button.textContent, asked("DELETE")]).toEqual(["true", 1]);
        isWatching = false;
        await act(async () => {
            root!.render(createElement(MantineProvider, { env: "test" }, createElement(MemoryRouter, { initialEntries: ["/"] }, createElement(Place), createElement(Follow, { activity: 2 }))));
            await settle();
        });
        expect(container.querySelector("button")!.textContent).toBe("false");
    });
});
