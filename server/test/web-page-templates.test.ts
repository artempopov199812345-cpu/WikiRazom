// @vitest-environment jsdom
/** Page templates in the interface: choosing one for a new page, saving a page as one, and the list of a space. */
import { MantineProvider } from "@mantine/core";
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PageDto, SpaceDto, TemplateDto } from "../../web/src/api.js";
import { CreatePageModal } from "../../web/src/components/CreatePageModal.js";
import { SaveTemplateModal } from "../../web/src/components/SaveTemplateModal.js";
import { SpaceProvider } from "../../web/src/components/SpaceContext.js";
import { TemplatesModal } from "../../web/src/components/space/TemplatesModal.js";
import { installMantineDom } from "./helpers/mantine-dom.js";

const me = vi.hoisted(() => ({ isAdmin: false }));
vi.mock("../../web/src/components/AuthContext.js", () => ({ useMe: () => me }));

installMantineDom();
// jsdom has no layout, so nothing to scroll to.
Element.prototype.scrollIntoView ??= () => {};

const template = (id: string, extra: Partial<TemplateDto> = {}): TemplateDto => ({
    id,
    spaceId: "s1",
    name: `Шаблон ${id}`,
    description: `Опис ${id}`,
    updatedAt: "2026-05-01T09:00:00.000Z",
    updatedBy: { type: "user", id: "u1", name: "Ірина" },
    canManage: true,
    ...extra,
});

const originalFetch = globalThis.fetch;
let templates: TemplateDto[];
let sent: { method: string; path: string; body: unknown }[];
/** Levels given on a space or a page, by its id. */
let grants: Record<string, string[]>;
let container: HTMLDivElement;
let root: Root;

const settle = () => act(async () => void (await new Promise((done) => setTimeout(done, 30))));
const field = (label: string) => {
    const caption = [...document.querySelectorAll("label")].find((element) => element.textContent?.startsWith(label));
    return caption ? (document.getElementById(caption.htmlFor) as HTMLInputElement) : undefined;
};
const options = async (label: string) => {
    await act(async () => field(label)!.click());
    await settle();
    return [...document.querySelectorAll<HTMLElement>("[role=option]")];
};
const choose = async (label: string, option: string) => {
    const found = (await options(label)).find((element) => element.textContent === option)!;
    await act(async () => found.click());
    await settle();
};
const type = (label: string, value: string) =>
    act(async () => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(label), value);
        field(label)!.dispatchEvent(new Event("input", { bubbles: true }));
    });
const click = async (find: (button: HTMLButtonElement) => boolean) => {
    await act(async () => [...document.querySelectorAll("button")].find(find)!.click());
    await settle();
};
const submit = () => click((button) => button.type === "submit");

async function show(element: ReactElement): Promise<void> {
    const router = createMemoryRouter([{ path: "*", element }]);
    await act(async () => root.render(createElement(MantineProvider, { env: "test" }, createElement(SpaceProvider, null, createElement(RouterProvider, { router })))));
    await settle();
}
const page = { id: "p", spaceId: "s1", title: "Зразок", breadcrumbs: [{ id: "above", title: "Розділ" }] } as PageDto;
const onClose = () => {};

beforeEach(() => {
    me.isAdmin = false;
    templates = [template("a"), template("w", { spaceId: null, canManage: false })];
    sent = [];
    grants = {};
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
        const { pathname, searchParams } = new URL(input, "https://wiki.example");
        const path = pathname.replace(/^\/api/, "");
        const method = init?.method ?? "GET";
        const reply = (body: unknown, status = 200) => new Response(status === 204 ? null : JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
        if (method !== "GET") {
            sent.push({ method, path, body: init?.body ? JSON.parse(String(init.body)) : null });
            if (method === "DELETE") {
                templates = templates.filter(({ id }) => path !== `/templates/${id}`);
                return reply(null, 204);
            }
            return reply({ id: "new" }, 201);
        }
        if (path === "/grants" && grants[searchParams.get("resourceId")!]) return reply(grants[searchParams.get("resourceId")!].map((level) => ({ level })));
        return path === "/spaces/s1/templates" ? reply(templates) : reply({ error: { code: "not_found", message: "Немає" } }, 404);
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

describe("CreatePageModal", () => {
    const open = () => show(createElement(CreatePageModal, { opened: true, onClose, spaceId: "s1", parentId: null }));

    it("makes a page from the chosen template, or a blank one", async () => {
        await open();
        await type("Назва", "Нарада");
        await submit();
        await choose("Шаблон", "Шаблон w · уся вікі");
        expect(document.body.textContent).toContain("Опис w");
        await submit();
        expect(sent.map(({ body }) => body)).toEqual([
            { spaceId: "s1", parentId: null, title: "Нарада", contentMd: "" },
            { spaceId: "s1", parentId: null, title: "Нарада", templateId: "w" },
        ]);
    });

    it("does not ask about templates where there are none", async () => {
        templates = [];
        await open();
        expect(field("Шаблон")).toBeUndefined();
    });
});

describe("SaveTemplateModal", () => {
    const open = () => show(createElement(SaveTemplateModal, { opened: true, onClose, page }));

    it("saves a new template of the space, named after the page", async () => {
        await open();
        await submit();
        expect(sent).toEqual([{ method: "POST", path: "/templates", body: { name: "Зразок", description: "", pageId: "p", spaceId: "s1" } }]);
    });

    it("replaces a template, keeping its name and description", async () => {
        await open();
        await choose("Куди зберегти", "Замінити «Шаблон a»");
        await submit();
        expect(sent).toEqual([{ method: "PATCH", path: "/templates/a", body: { name: "Шаблон a", description: "Опис a", pageId: "p" } }]);
    });

    it("offers the whole wiki to a workspace admin only, and never a template of others", async () => {
        await open();
        expect((await options("Куди зберегти")).map((option) => option.textContent)).toEqual(["Новий шаблон цього простору", "Замінити «Шаблон a»"]);
        me.isAdmin = true;
        await open();
        await choose("Куди зберегти", "Новий шаблон для всієї вікі");
        expect(document.body.textContent).toContain("Текст і зображення побачать усі користувачі вікі");
        await submit();
        expect(sent).toMatchObject([{ body: { spaceId: null } }]);
    });

    it("warns that a page closed to someone will be open in the template", async () => {
        const warns = () => document.body.textContent!.includes("Ця сторінка закрита для частини людей");
        const seen = async (levels: typeof grants) => {
            grants = levels;
            await show(createElement(SaveTemplateModal, { opened: false, onClose, page }));
            await open();
            return warns();
        };
        expect(await seen({ s1: ["read"], above: ["edit"], p: ["read"] })).toBe(false);
        expect(await seen({ p: ["read", "none"] })).toBe(true);
        expect(await seen({ above: ["none"], p: [] })).toBe(true);
        me.isAdmin = true;
        expect(await seen({ s1: ["none"], above: [], p: [] })).toBe(false); // who cannot read the space sees no templates of it
        await choose("Куди зберегти", "Новий шаблон для всієї вікі");
        expect(warns()).toBe(true);
        await submit();
        expect(sent).toHaveLength(1);
    });
});

describe("TemplatesModal", () => {
    const open = () => show(createElement(TemplatesModal, { opened: true, onClose, space: { id: "s1" } as SpaceDto }));
    const labelled = (start: string) => (button: HTMLButtonElement) => button.getAttribute("aria-label")?.startsWith(start) ?? false;

    it("changes the name and description of a template the viewer manages", async () => {
        await open();
        expect([...document.querySelectorAll("button")].filter(labelled("Змінити"))).toHaveLength(1);
        await click(labelled("Змінити"));
        await type("Назва шаблону", "Протокол");
        await submit();
        expect(sent).toEqual([{ method: "PATCH", path: "/templates/a", body: { name: "Протокол", description: "Опис a" } }]);
        expect(field("Назва шаблону")).toBeUndefined();
    });

    it("deletes a template after a confirmation", async () => {
        await open();
        await click(labelled("Видалити шаблон"));
        expect(sent).toEqual([]);
        await click((button) => button.textContent === "Видалити");
        expect(sent).toEqual([{ method: "DELETE", path: "/templates/a", body: null }]);
        expect(document.body.textContent).not.toContain("Опис a");
        expect(document.body.textContent).toContain("Шаблон w");
    });
});
