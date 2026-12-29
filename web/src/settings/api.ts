/*
 * Typed client for the settings endpoints (docs/settings.md). Errors are ApiError, like the rest of the app.
 */
import { ApiError, type MailStatus, UNAUTHORIZED_EVENT } from "../api";
import type { AdminSettings, SettingsPatch, TestKind, TestResult } from "./types";

async function call<T>(path: string, init: { method: string; body?: unknown }): Promise<T> {
    const request: RequestInit = { method: init.method, credentials: "same-origin" };
    if (init.body !== undefined) {
        request.headers = { "Content-Type": "application/json" };
        request.body = JSON.stringify(init.body);
    }

    let response: Response;
    try {
        response = await fetch(`/api${path}`, request);
    } catch {
        throw new ApiError(0, "network", "Немає з'єднання з сервером");
    }

    const text = await response.text();
    let json: unknown = undefined;
    if (text) {
        try {
            json = JSON.parse(text);
        } catch {
            json = undefined;
        }
    }

    if (!response.ok) {
        const error = (json as { error?: { code?: string; message?: string } } | undefined)?.error;
        if (response.status === 401 && path.startsWith("/admin/")) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
        throw new ApiError(response.status, error?.code ?? "error", error?.message ?? `Помилка сервера (${response.status})`);
    }
    return json as T;
}

export const settingsApi = {
    /** Login screen and branding. No session needed. */
    publicSettings: () => call<unknown>("/settings/public", { method: "GET" }),
    /** Appearance and feature flags for a signed-in user. */
    clientSettings: () => call<unknown>("/settings/client", { method: "GET" }),
    /** Full registry with values and sources (admin only). */
    adminSettings: () => call<AdminSettings>("/admin/settings", { method: "GET" }),
    /** Saves changed values; returns the registry in the same shape as the GET. */
    saveAdminSettings: (values: SettingsPatch) => call<AdminSettings>("/admin/settings", { method: "PATCH", body: { values } }),
    /** What keeps the wiki from mailing people (admin only). */
    mailStatus: () => call<MailStatus>("/admin/settings/mail", { method: "GET" }),
    /** Live check of a channel with the saved configuration. Never echoes secrets. */
    testSetting: (kind: TestKind) => call<TestResult>(`/admin/settings/test/${kind}`, { method: "POST", body: {} }),
};

/**
 * Signed-in view first. The public subset only when the person is signed out (401) or the endpoint refuses (403).
 * Any other failure (network, 5xx) is thrown, so a snapshot already loaded is kept instead of being replaced by the
 * public subset, which has none of the ai.* or voice.* switches.
 */
export async function loadClientPayload(): Promise<unknown> {
    try {
        return await settingsApi.clientSettings();
    } catch (error) {
        if (error instanceof ApiError && (error.status === 401 || error.status === 403)) return settingsApi.publicSettings();
        throw error;
    }
}

/** Window event: the client settings, or an AI or dictation status, may be out of date. SettingsProvider reloads on it. */
export const SETTINGS_STALE_EVENT = "wrz:settings-stale";

/**
 * Called when a request is refused for a feature or configuration reason (AI: 403 or 503; dictation: 400, 403 or 503).
 * The refusal means the snapshot the page holds may be out of date, so it is reloaded and the cached statuses are asked again.
 */
export function markSettingsStale(): void {
    if (typeof window !== "undefined") window.dispatchEvent(new Event(SETTINGS_STALE_EVENT));
}
