/**
 * The number on the bell: one small shared store, so both bells (sidebar and phone header), the list and the pages that
 * read notifications show the same count.
 */
import { useEffect, useSyncExternalStore } from "react";
import { api } from "./api.js";

/** How often an open tab asks for the count. A hidden tab does not ask; it does when it comes back. */
export const UNREAD_POLL_MS = 60_000;

let unread = 0;
/** Numbers the requests and the changes made here: an answer older than any of them is dropped. */
let latest = 0;
const listeners = new Set<() => void>();

function set(next: number): void {
    if (next === unread) return;
    unread = next;
    for (const listener of listeners) listener();
}

/** Takes the count from a request that answers it. A failed count request keeps the old number; the next one corrects it. */
async function follow(request: Promise<number>): Promise<number> {
    const ticket = ++latest;
    const count = await request;
    if (ticket === latest) set(count);
    return count;
}

export const refreshUnread = async (): Promise<void> => {
    await follow(api.countUnread()).catch(() => undefined);
};

/** Marks notifications read on the server; the bell takes the number that stays, and the caller gets it. */
export const readNotices = (which: Parameters<typeof api.readNotifications>[0]): Promise<number> => follow(api.readNotifications(which));

/** Forgets the count of the account that was signed in. Called when the signed-in user changes. */
export function resetUnread(): void {
    latest += 1;
    set(0);
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

export const useUnread = (): number => useSyncExternalStore(subscribe, () => unread);

/** Keeps the count fresh while the app is open. Mounted once, by the layout. */
export function useUnreadPolling(): void {
    useEffect(() => {
        const refresh = () => {
            if (document.visibilityState === "visible") void refreshUnread();
        };
        refresh();
        const timer = window.setInterval(refresh, UNREAD_POLL_MS);
        document.addEventListener("visibilitychange", refresh);
        return () => {
            window.clearInterval(timer);
            document.removeEventListener("visibilitychange", refresh);
        };
    }, []);
}
