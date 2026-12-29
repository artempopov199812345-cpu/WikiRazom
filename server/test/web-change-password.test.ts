// @vitest-environment jsdom
/** The dialog that changes one's own password: what it lets through, what it sends, and that it forgets the passwords. */
import { MantineProvider } from "@mantine/core";
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ChangePasswordModal } from "../../web/src/components/ChangePasswordModal.js";
import { installMantineDom } from "./helpers/mantine-dom.js";

installMantineDom();

const originalFetch = globalThis.fetch;
let status: number;
let sent: { path: string; body: unknown }[];
let container: HTMLDivElement;
let root: Root;
const onClose = vi.fn();

const render = (opened: boolean) => act(async () => root.render(createElement(MantineProvider, { env: "test" }, createElement(ChangePasswordModal, { opened, onClose }))));
const inputs = () => [...document.querySelectorAll<HTMLInputElement>("form input")];
const submitButton = () => document.querySelector<HTMLButtonElement>("form button[type=submit]")!;

async function fill(...values: string[]): Promise<void> {
    for (const [index, value] of values.entries()) {
        await act(async () => {
            Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(inputs()[index], value);
            inputs()[index].dispatchEvent(new Event("input", { bubbles: true }));
        });
    }
}

async function submit(): Promise<void> {
    await act(async () => {
        submitButton().click();
        await new Promise((done) => setTimeout(done, 20));
    });
}

beforeEach(async () => {
    status = 204;
    sent = [];
    onClose.mockReset();
    globalThis.fetch = (async (input: string, init?: RequestInit) => {
        sent.push({ path: input, body: JSON.parse(String(init?.body)) });
        return status === 204
            ? new Response(null, { status })
            : new Response(JSON.stringify({ error: { code: "forbidden", message: "Невірний поточний пароль" } }), { status, headers: { "Content-Type": "application/json" } });
    }) as unknown as typeof fetch;
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    await render(true);
});

afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    globalThis.fetch = originalFetch;
});

describe("ChangePasswordModal", () => {
    it("sends the current and the new password, then closes", async () => {
        await fill("old-password-1", "new-password-1", "new-password-1");
        await submit();
        expect(sent).toEqual([{ path: "/api/auth/password", body: { currentPassword: "old-password-1", newPassword: "new-password-1" } }]);
        expect(onClose).toHaveBeenCalledTimes(1);
    });

    it("holds back until the new password is repeated the same", async () => {
        expect(submitButton().disabled).toBe(true);
        await fill("old-password-1", "new-password-1", "new-password-2");
        expect(submitButton().disabled).toBe(true);
        expect(document.body.textContent).toContain("Паролі не збігаються");
    });

    it("stays open with what was typed when the server refuses, and forgets it once closed", async () => {
        status = 403;
        await fill("wrong-password", "new-password-1", "new-password-1");
        await submit();
        expect(onClose).not.toHaveBeenCalled();
        expect(inputs().map((input) => input.value)).toEqual(["wrong-password", "new-password-1", "new-password-1"]);

        await render(false);
        await render(true);
        expect(inputs().map((input) => input.value)).toEqual(["", "", ""]);
    });
});
