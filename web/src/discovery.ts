/**
 * Discovery API client: favourites, recent changes, recently viewed, neighbours in tree order.
 * Contract: docs/API.md ("Discovery"). Favourites are a small shared store so the star button,
 * the sidebar, the home page and the search palette stay in sync without refetching each other.
 */
import { useEffect, useSyncExternalStore } from "react";
import { ApiError, UNAUTHORIZED_EVENT } from "./api.js";

export interface DiscoveryActor {
    id: string;
    name: string;
    type: "user" | "agent";
}

export interface DiscoveryItem {
    pageId: string;
    title: string;
    /** One emoji, or ''. Optional: an older server does not send it. */
    icon?: string;
    spaceId: string;
    spaceKey: string;
    spaceName: string;
    spaceIcon: string;
    updatedAt: string;
    updatedBy: DiscoveryActor | null;
    version: number;
    excerpt: string;
}

export interface ViewedItem extends DiscoveryItem {
    viewedAt: string;
}

export interface FavoriteItem extends DiscoveryItem {
    starredAt: string;
}

export interface PageNeighbour {
    pageId: string;
    title: string;
}

export interface PageNeighbours {
    previous: PageNeighbour | null;
    next: PageNeighbour | null;
}

async function call<T>(method: string, path: string): Promise<T> {
    let response: Response;
    try {
        response = await fetch(`/api${path}`, { method, credentials: "same-origin" });
    } catch {
        throw new ApiError(0, "network", "Немає з'єднання з сервером");
    }
    if (response.status === 204) return undefined as T;
    const text = await response.text();
    let json: unknown;
    try {
        json = text ? JSON.parse(text) : undefined;
    } catch {
        json = undefined;
    }
    if (!response.ok) {
        if (response.status === 401) window.dispatchEvent(new Event(UNAUTHORIZED_EVENT));
        const error = (json as { error?: { code?: string; message?: string } } | undefined)?.error;
        throw new ApiError(response.status, error?.code ?? "error", error?.message ?? `Помилка сервера (${response.status})`);
    }
    return json as T;
}

const limitQuery = (limit?: number, spaceId?: string): string => {
    const params = new URLSearchParams();
    if (limit) params.set("limit", String(limit));
    if (spaceId) params.set("spaceId", spaceId);
    const text = params.toString();
    return text ? `?${text}` : "";
};

export const discovery = {
    recentChanges: (limit = 20, spaceId?: string) => call<DiscoveryItem[]>("GET", `/discovery/recent-changes${limitQuery(limit, spaceId)}`),
    recentlyViewed: (limit = 10) => call<ViewedItem[]>("GET", `/discovery/recently-viewed${limitQuery(limit)}`),
    /** Never rejects: a missed view only affects "Продовжити читання" and leaves the notifications of the page unread. */
    recordView: (pageId: string): Promise<void> => call<void>("POST", `/discovery/views/${encodeURIComponent(pageId)}`).catch(() => undefined),
    neighbours: (pageId: string) => call<PageNeighbours>("GET", `/pages/${encodeURIComponent(pageId)}/neighbours`),
};

// ---- favourites store -------------------------------------------------------------------------------------------

interface FavoritesState {
    items: FavoriteItem[];
    loaded: boolean;
    error: string | null;
}

let state: FavoritesState = { items: [], loaded: false, error: null };
let loading: Promise<void> | null = null;
/** Bumped by resetFavorites: a response that was asked for by an earlier account is dropped, not shown. */
let generation = 0;
/** Numbers the list requests. Only the newest one writes the store, so an older response cannot overwrite a newer one. */
let latestRequest = 0;
const listeners = new Set<() => void>();

function setState(next: FavoritesState): void {
    state = next;
    for (const listener of listeners) listener();
}

/** Loads (or reloads) the favourites; concurrent callers share the in-flight request, a forced one replaces it. */
export function loadFavorites(force = false): Promise<void> {
    if (loading && !force) return loading;
    const started = generation;
    const ticket = ++latestRequest;
    const isCurrent = (): boolean => started === generation && ticket === latestRequest;
    const request: Promise<void> = call<FavoriteItem[]>("GET", "/favorites")
        .then((items) => {
            if (isCurrent()) setState({ items, loaded: true, error: null });
        })
        .catch((err: unknown) => {
            if (isCurrent()) setState({ ...state, loaded: true, error: err instanceof Error ? err.message : "Помилка" });
        })
        .finally(() => {
            if (loading === request) loading = null;
        });
    loading = request;
    return request;
}

/**
 * Forgets the favourites of the account that was signed in, so the next reader loads their own. Responses still on the
 * way are ignored. Called when the signed-in user changes.
 */
export function resetFavorites(): void {
    generation += 1;
    loading = null;
    setState({ items: [], loaded: false, error: null });
}

export const isFavorite = (pageId: string): boolean => state.items.some((item) => item.pageId === pageId);

/** The server lists favourites newest star first. */
const newestFirst = (items: FavoriteItem[]): FavoriteItem[] =>
    [...items].sort((a, b) => (a.starredAt < b.starredAt ? 1 : a.starredAt > b.starredAt ? -1 : 0));

/**
 * Unstarring removes the page at once; starring shows once the server has saved it. A refused toggle puts back only
 * its own page, never a snapshot of the whole list, so other toggles that succeeded meanwhile keep their effect. Both
 * outcomes then reload the list, so the server decides what is starred.
 */
export async function toggleFavorite(pageId: string): Promise<boolean> {
    const started = generation;
    const starring = !isFavorite(pageId);
    const previous = state.items.find((item) => item.pageId === pageId);
    if (!starring) setState({ ...state, items: state.items.filter((item) => item.pageId !== pageId) });
    try {
        await call<void>(starring ? "PUT" : "DELETE", `/favorites/${encodeURIComponent(pageId)}`);
    } catch (err) {
        // A refused toggle after the account changed must not touch the next account's list.
        if (started === generation) {
            if (previous && !isFavorite(pageId)) setState({ ...state, items: newestFirst([...state.items, previous]) });
            void loadFavorites(true);
        }
        throw err;
    }
    // The reload also supersedes any list that was requested before this change and would now show a stale state.
    if (started === generation) await loadFavorites(true);
    return starring;
}

function subscribe(listener: () => void): () => void {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/** Shared favourites for any component; the first subscriber triggers the load. */
export function useFavorites(): FavoritesState {
    const snapshot = useSyncExternalStore(subscribe, () => state);
    useEffect(() => {
        if (!state.loaded) void loadFavorites();
    }, []);
    return snapshot;
}
