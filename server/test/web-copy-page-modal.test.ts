// @vitest-environment jsdom
/** The copy dialog: which places it offers, when it asks about subpages, and what it sends. */
import { MantineProvider } from "@mantine/core";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PageDto, SpaceDto, TreeNode } from "../../web/src/api.js";
import { CopyPageModal } from "../../web/src/components/CopyPageModal.js";
import { SpaceProvider } from "../../web/src/components/SpaceContext.js";
import { installMantineDom } from "./helpers/mantine-dom.js";

installMantineDom();
// jsdom has no layout, so nothing to scroll to.
Element.prototype.scrollIntoView ??= () => {};

const node = (id: string, parentId: string | null, level: TreeNode["level"] = "edit"): TreeNode =>
    ({ id, parentId, title: `Сторінка ${id}`, status: "published", position: 0, level, stale: false, verifiedAt: null, reviewIntervalDays: null });
const page = { id: "p", spaceId: "s1", parentId: "top", title: "Регламент" } as PageDto;

const originalFetch = globalThis.fetch;
let spaces: Partial<SpaceDto>[];
let trees: Record<string, TreeNode[]>;
let sent: unknown[];
let container: HTMLDivElement;
let root: Root;
let router: ReturnType<typeof createMemoryRouter>;
const onClose = vi.fn();

const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 30))));
const field = (label: string) => {
    const caption = [...document.querySelectorAll("label")].find((element) => element.textContent?.startsWith(label));
    return caption ? (document.getElementById(caption.htmlFor) as HTMLInputElement) : undefined;
};
const choices = () => [...document.querySelectorAll<HTMLElement>("[role=option]")].map((option) => option.textContent);
const choose = async (label: string, option: string) => {
    await act(async () => field(label)!.click());
    await settle();
    await act(async () => [...document.querySelectorAll<HTMLElement>("[role=option]")].find((element) => element.textContent === option)!.click());
    await settle();
};
const submit = async () => {
    await act(async () => document.querySelector<HTMLButtonElement>("button[type=submit]")!.click());
    await settle();
};

async function open(): Promise<void> {
    router = createMemoryRouter([{ path: "*", element: createElement(CopyPageModal, { opened: true, onClose, page }) }]);
    await act(async () => root.render(createElement(MantineProvider, { env: "test" }, createElement(SpaceProvider, null, createElement(RouterProvider, { router })))));
    await settle();
}

beforeEach(() => {
    spaces = [{ id: "s1", name: "Операції", level: "edit" }, { id: "s2", name: "Кадри", level: "read" }];
    trees = { s1: [node("top", null), node("p", "top"), node("child", "p"), node("deep", "child"), node("locked", null, "read")], s2: [] };
    sent = [];
    onClose.mockReset();
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
        const path = new URL(input, "https://wiki.example").pathname;
        const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
        if (path === "/api/spaces") return reply(spaces);
        const tree = /^\/api\/spaces\/([^/]+)\/tree$/.exec(path);
        if (tree) return reply(trees[tree[1]]);
        if (path === "/api/pages/p/copy" && init?.method === "POST") {
            sent.push(JSON.parse(String(init.body)));
            return reply({ id: "copy" }, 201);
        }
        return reply({ error: { code: "not_found", message: "Немає" } }, 404);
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

describe("CopyPageModal", () => {
    it("offers to put the copy next to the page, and opens it", async () => {
        await open();
        expect(field("Назва копії")!.value).toBe("Регламент (копія)");
        expect(field("Батьківська сторінка")!.value).toBe("Сторінка top");
        await submit();
        expect(sent).toEqual([{ spaceId: "s1", parentId: "top", title: "Регламент (копія)", withSubpages: false }]);
        expect(onClose).toHaveBeenCalledTimes(1);
        expect(router.state.location.pathname).toBe("/p/copy");
    });

    it("counts the subpages of every depth and copies them when asked", async () => {
        await open();
        const box = document.querySelector<HTMLInputElement>("input[type=checkbox]")!;
        expect(document.body.textContent).toContain("Разом із підсторінками (2)");
        await act(async () => box.click());
        await submit();
        expect(sent).toMatchObject([{ withSubpages: true }]);
    });

    it("does not ask about subpages of a page without them", async () => {
        trees.s1 = [node("top", null), node("p", "top")];
        await open();
        expect(document.querySelector("input[type=checkbox]")).toBeNull();
    });

    it("lists only the places the reader may edit", async () => {
        await open();
        await act(async () => field("Батьківська сторінка")!.click());
        await settle();
        expect(choices()).toContain("Корінь простору");
        expect(choices()).toContain("Сторінка top / Сторінка p");
        expect(choices()).not.toContain("Сторінка locked");
    });

    it("refuses a space with no such place, and takes one page of it when there is one", async () => {
        await open();
        await choose("Простір", "Кадри");
        expect(document.body.textContent).toContain("У цьому просторі ви не можете створювати сторінки");
        expect(document.querySelector<HTMLButtonElement>("button[type=submit]")!.disabled).toBe(true);

        trees.s2 = [node("mine", null)];
        await choose("Простір", "Операції");
        await choose("Простір", "Кадри");
        expect(field("Батьківська сторінка")!.value).toBe("Сторінка mine");
        await submit();
        expect(sent).toMatchObject([{ spaceId: "s2", parentId: "mine" }]);
    });
});
