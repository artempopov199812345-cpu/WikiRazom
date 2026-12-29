// @vitest-environment jsdom
/**
 * Acknowledgement under an article: a reader confirms once and then sees when; the people who look after the page see the
 * tally, the report and its CSV; a page that does not ask shows nothing until the page actions open its settings.
 */
import { MantineProvider } from "@mantine/core";
import { notifications } from "@mantine/notifications";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AcknowledgementBar, openAcknowledgementSetup } from "../../web/src/components/page/AcknowledgementBar.js";
import type { AcknowledgementDto } from "../../web/src/api.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const ORIGIN = "https://wiki.example";
const PAGE = "page-1";
const originalFetch = globalThis.fetch;
let root: Root | null = null;
let container: HTMLDivElement | null = null;
let current: AcknowledgementDto;
let requests: string[];
let reminded = 0;

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const settle = async () => {
    for (let i = 0; i < 4; i++) await new Promise<void>((done) => setTimeout(done, 0));
};
const MARK = { at: "2026-12-22T10:00:00.000Z", pageVersion: 3, imported: false, statement: "" };

// jsdom has no matchMedia or ResizeObserver; Mantine looks for them when it mounts (the Textarea autosizes).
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

// The autosizing Textarea of Mantine listens to font loading, which jsdom does not model.
if (!("fonts" in document)) {
    Object.defineProperty(document, "fonts", { configurable: true, value: { addEventListener: () => {}, removeEventListener: () => {} } });
}


async function mount(state: AcknowledgementDto) {
    current = state;
    await act(async () => {
        root!.render(createElement(MantineProvider, null, createElement(AcknowledgementBar, { pageId: PAGE, version: 3 })));
        await settle();
    });
}

function button(text: string): HTMLButtonElement {
    const found = [...document.querySelectorAll("button")].find((element) => element.textContent?.trim() === text);
    if (!found) throw new Error(`немає кнопки «${text}»`);
    return found;
}

async function press(text: string) {
    await act(async () => {
        button(text).click();
        await settle();
    });
}

beforeEach(() => {
    requests = [];
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
        const method = init?.method ?? "GET";
        const path = new URL(input, ORIGIN).pathname;
        requests.push(`${method} ${path}${init?.body ? ` ${String(init.body)}` : ""}`);
        if (path === `/api/pages/${PAGE}/acknowledgement/confirm`) current = { ...current, mine: MARK };
        else if (path === `/api/pages/${PAGE}/acknowledgement/remind`) return json(200, { reminded });
        else if (path === "/api/directory") return json(200, { users: [], agents: [], groups: [] });
        else if (path !== `/api/pages/${PAGE}/acknowledgement`) return json(404, { error: { code: "not_found", message: "Немає" } });
        return json(200, current);
    }) as unknown as typeof fetch;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    container?.remove();
    root = null;
    container = null;
    globalThis.fetch = originalFetch;
});

describe("AcknowledgementBar", () => {
    it("lets a reader confirm once, then shows when they did", async () => {
        await mount({ enabled: true, statement: "Ознайомлений з політикою", mine: null, report: null });
        expect(container!.textContent).toContain("Ознайомлений з політикою");
        await press("Ознайомлений");
        expect(requests).toContain(`POST /api/pages/${PAGE}/acknowledgement/confirm {"version":3}`);
        expect(container!.textContent).toContain("Ви ознайомились");
        expect([...container!.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Ознайомлений");
    });

    it("shows nothing on a page that does not ask, and opens the settings when the page actions ask", async () => {
        await mount({ enabled: false, statement: "", mine: null, report: null });
        expect(container!.querySelector("section, button, .mantine-Skeleton-root")).toBeNull();
        await act(async () => {
            openAcknowledgementSetup("other-page");
            await settle();
        });
        expect(document.body.textContent).not.toContain("Увімкнути");
        await act(async () => {
            openAcknowledgementSetup(PAGE);
            await settle();
        });
        expect(button("Увімкнути")).toBeTruthy();
    });

    it("counts only those who acknowledged while nobody in particular is asked", async () => {
        await mount({ enabled: true, statement: "", mine: null, report: { audience: [], people: [{ userId: "u2", name: "Богдан", asked: false, marks: [MARK] }] } });
        expect(container!.textContent).toContain("Ознайомились 1");
        expect(container!.textContent).not.toContain("з 1");
    });

    it("asks for the state again when the page is loaded again", async () => {
        const show = async (loaded: object) =>
            act(async () => {
                root!.render(createElement(MantineProvider, null, createElement(AcknowledgementBar, { pageId: PAGE, version: 3, loaded })));
                await settle();
            });
        current = { enabled: false, statement: "", mine: null, report: null };
        await show({ load: 1 });
        expect(container!.querySelector("button")).toBeNull();
        current = { enabled: true, statement: "", mine: null, report: null };
        await show({ load: 2 });
        expect(button("Ознайомлений")).toBeTruthy();
    });

    it("offers a reminder while somebody asked has not acknowledged, and says whether anyone was reminded", async () => {
        const people = [{ userId: "u1", name: "Алла", asked: true, marks: [] }, { userId: "u2", name: "Богдан", asked: true, marks: [MARK] }];
        const asking = (listed: typeof people): AcknowledgementDto => ({ enabled: true, statement: "", mine: MARK, report: { audience: [{ type: "user", id: "u1", name: "Алла" }], people: listed } });
        const said = vi.spyOn(notifications, "show").mockReturnValue("");
        await mount(asking(people));
        reminded = 1;
        await press("Нагадати");
        expect(requests).toContain(`POST /api/pages/${PAGE}/acknowledgement/remind {}`);
        reminded = 0;
        await press("Нагадати");
        expect(said.mock.calls.map(([toast]) => toast.title)).toEqual(["Нагадано", "Нагадувати ще рано"]);
        said.mockRestore();

        await act(async () => root!.unmount());
        root = createRoot(container!);
        await mount(asking(people.slice(1)));
        expect([...container!.querySelectorAll("button")].map((b) => b.textContent)).not.toContain("Нагадати");
    });

    it("gives the people who look after the page the tally and a CSV report of who has and has not acknowledged", async () => {
        await mount({
            enabled: true,
            statement: "",
            mine: MARK,
            report: {
                audience: [{ type: "group", id: "g1", name: "Команда" }],
                people: [
                    { userId: "u1", name: "Алла", asked: true, marks: [] },
                    { userId: "u2", name: "Богдан", asked: true, marks: [MARK, { at: "2024-05-01T10:00:00.000Z", pageVersion: null, imported: true, statement: "Завірено ревізію 2" }] },
                    { userId: "u3", name: "Віра", asked: false, marks: [MARK] },
                ],
            },
        });
        expect(container!.textContent).toContain("Ознайомились 1 з 2");
        let csv: Blob | undefined;
        URL.createObjectURL = ((blob: Blob) => {
            csv = blob;
            return "blob:csv";
        }) as typeof URL.createObjectURL;
        URL.revokeObjectURL = () => {};
        await press("Звіт");
        await press("Завантажити CSV");
        const text = await csv!.text();
        expect(text).toContain("Алла;Так;Ще ні;");
        expect(text).toContain("Віра;Ні;");
        expect(text).toContain("Версія 3");
        expect(text).toContain("Перенесено: Завірено ревізію 2");
    });
});
