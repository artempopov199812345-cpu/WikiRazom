// @vitest-environment jsdom
/** The colour menu of the editor's toolbar: what it offers, what it applies, and how it takes a colour away. */
import { en } from "@blocknote/core/locales";
import { MantineProvider } from "@mantine/core";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ColorMenu, type ColorMenuProps } from "../../web/src/editor/ColorMenu.js";
import { installMantineDom } from "./helpers/mantine-dom.js";

installMantineDom();

const editor = { dictionary: en, addStyles: vi.fn(), removeStyles: vi.fn(), focus: vi.fn() };
let container: HTMLDivElement;
let root: Root;

const button = (): HTMLButtonElement => container.querySelector("button")!;
const group = (label: string): HTMLElement => document.querySelector(`[role=group][aria-label="${label}"]`)!;
const swatch = (section: string, name: string): HTMLButtonElement => group(section).querySelector(`button[aria-label="${name}"]`)!;
const click = (element: HTMLElement) => act(async () => element.click());

async function open(active: ColorMenuProps["active"]): Promise<void> {
    const menu = createElement(ColorMenu, { editor: editor as unknown as ColorMenuProps["editor"], active });
    await act(async () => root.render(createElement(MantineProvider, { env: "test" }, menu)));
    await click(button());
}

beforeEach(() => {
    for (const spy of [editor.addStyles, editor.removeStyles, editor.focus]) spy.mockReset();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
});

afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
});

it("offers the palette for text and background and applies the chosen colour", async () => {
    await open({ textColor: "default", backgroundColor: "default" });
    expect(button().getAttribute("aria-pressed")).toBe("false");
    expect(group("Text").querySelectorAll("button")).toHaveLength(10);
    await click(swatch("Text", "Red"));
    expect(editor.addStyles).toHaveBeenCalledWith({ textColor: "red" });
    expect(editor.focus).toHaveBeenCalled();
});

it("colours the background apart from the text", async () => {
    await open({ textColor: "red", backgroundColor: "default" });
    expect(button().getAttribute("aria-pressed")).toBe("true");
    expect(swatch("Text", "Red").getAttribute("aria-pressed")).toBe("true");
    await click(swatch("Background", "Yellow"));
    expect(editor.addStyles).toHaveBeenCalledWith({ backgroundColor: "yellow" });
});

it("takes a colour away with the default one", async () => {
    await open({ textColor: "red", backgroundColor: "yellow" });
    await click(swatch("Text", "Auto"));
    expect(editor.removeStyles).toHaveBeenCalledWith({ textColor: "red" });
    expect(editor.addStyles).not.toHaveBeenCalled();
});
