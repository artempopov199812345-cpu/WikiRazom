// @vitest-environment jsdom
/** The trash of a space: what a row says, and that restoring a page reloads the list and tells the space page. */
import { MantineProvider } from "@mantine/core";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SpaceDto, TrashItemDto } from "../../web/src/api.js";
import { TrashModal } from "../../web/src/components/space/TrashModal.js";
import { installMantineDom } from "./helpers/mantine-dom.js";

installMantineDom();

const item = (id: string, extra: Partial<TrashItemDto> = {}): TrashItemDto => ({
    id,
    title: `Сторінка ${id}`,
    icon: "",
    pages: 1,
    deletedAt: "2026-05-01T09:00:00.000Z",
    deletedBy: { type: "user", id: "u1", name: "Ірина" },
    parentDeleted: false,
    purgeAt: "2026-05-31T09:00:00.000Z",
    ...extra,
});

const originalFetch = globalThis.fetch;
let trash: TrashItemDto[];
let restoreStatus: number;
let container: HTMLDivElement;
let root: Root;
const onRestored = vi.fn();

const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 20))));
const rows = () => [...document.querySelectorAll<HTMLElement>(".list-row")];
const row = (title: string) => rows().find((element) => element.textContent?.includes(title))!;

async function open(): Promise<void> {
    const space = { id: "s1", key: "OPS", name: "Операції" } as SpaceDto;
    await act(async () => root.render(createElement(MantineProvider, { env: "test" }, createElement(TrashModal, { opened: true, onClose: () => {}, space, onRestored }))));
    await settle();
}

beforeEach(() => {
    trash = [item("a", { pages: 4 }), item("b", { parentDeleted: true, purgeAt: null })];
    restoreStatus = 200;
    onRestored.mockReset();
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
        const path = new URL(input, "https://wiki.example").pathname;
        const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
        if (path === "/api/spaces/s1/trash") return reply(200, trash);
        const restored = /^\/api\/pages\/([^/]+)\/undelete$/.exec(path);
        if (init?.method === "POST" && restored) {
            if (restoreStatus !== 200) return reply(restoreStatus, { error: { code: "conflict", message: "Не зараз" } });
            trash = trash.filter(({ id }) => id !== restored[1]).map((left) => ({ ...left, parentDeleted: false }));
            return reply(200, { id: restored[1] });
        }
        return reply(404, { error: { code: "not_found", message: "Немає" } });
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

describe("TrashModal", () => {
    it("says who deleted a page, with how many subpages and until when it is kept", async () => {
        await open();
        expect(row("Сторінка a").textContent).toContain("Ірина");
        expect(row("Сторінка a").textContent).toContain("разом із 3 підсторінками");
        expect(row("Сторінка a").textContent).toContain("зникне назавжди");
        expect(row("Сторінка b").textContent).not.toContain("підсторін");
        expect(row("Сторінка b").textContent).not.toContain("зникне назавжди");
    });

    it("offers no button for a page whose parent has to come back first, until it has", async () => {
        await open();
        expect(row("Сторінка b").querySelector("button")).toBeNull();
        expect(row("Сторінка b").textContent).toContain("Спершу відновіть батьківську сторінку");

        await act(async () => row("Сторінка a").querySelector("button")!.click());
        await settle();

        expect(onRestored).toHaveBeenCalledTimes(1);
        expect(rows()).toHaveLength(1);
        expect(row("Сторінка b").querySelector("button")).not.toBeNull();
    });

    it("keeps the page in the list when the server refuses", async () => {
        restoreStatus = 409;
        await open();
        await act(async () => row("Сторінка a").querySelector("button")!.click());
        await settle();
        expect(onRestored).not.toHaveBeenCalled();
        expect(rows()).toHaveLength(2);
    });

    it("says so when the trash is empty", async () => {
        trash = [];
        await open();
        expect(document.body.textContent).toContain("Кошик порожній");
    });
});
