// @vitest-environment jsdom
/** Links of a page being read: one to a page goes through the router, a mention of a person leads nowhere. */
import { act, createElement, useRef } from "react";
import { createRoot } from "react-dom/client";
import { createMemoryRouter, RouterProvider } from "react-router-dom";
import { expect, it } from "vitest";
import { useInternalLinks } from "../../web/src/editor/readmode/useInternalLinks.js";
import { installMantineDom } from "./helpers/mantine-dom.js";

installMantineDom();

function Article() {
    const ref = useRef<HTMLDivElement>(null);
    useInternalLinks(ref, true);
    return createElement("div", { ref }, createElement("a", { href: "/p/p1" }, "Сторінка"), createElement("a", { href: "/u/u1" }, "@Олена"));
}

it("opens pages in the same tab and keeps a click on a mention on the page, with Ctrl too", async () => {
    const container = document.body.appendChild(document.createElement("div"));
    const root = createRoot(container);
    const router = createMemoryRouter([{ path: "*", element: createElement(Article) }]);
    await act(async () => root.render(createElement(RouterProvider, { router })));
    const click = async (text: string, init: MouseEventInit = {}) => {
        const event = new MouseEvent("click", { bubbles: true, cancelable: true, ...init });
        await act(async () => void [...container.querySelectorAll("a")].find((link) => link.textContent === text)!.dispatchEvent(event));
        return [event.defaultPrevented, router.state.location.pathname];
    };
    expect(await click("@Олена")).toEqual([true, "/"]);
    expect(await click("@Олена", { ctrlKey: true })).toEqual([true, "/"]);
    expect(await click("Сторінка")).toEqual([true, "/p/p1"]);
    await act(async () => root.unmount());
});
