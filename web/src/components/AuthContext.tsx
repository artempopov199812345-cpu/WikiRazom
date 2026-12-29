import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, ApiError, UNAUTHORIZED_EVENT, type Me } from "../api";
import { resetFavorites } from "../discovery";
import { purgeUnownedDrafts } from "../editor/drafts";
import { clearPreviewCache } from "../editor/readmode/previewCache";
import { resetUnread } from "../notices";

interface AuthValue {
    /** null while the boot request is running or when nobody is signed in. */
    me: Me | null;
    loading: boolean;
    setMe: (me: Me | null) => void;
    logout: () => Promise<void>;
}

const AuthContext = createContext<AuthValue | null>(null);

/**
 * The module-level caches (hover previews, the favourites list, the unread count) hold what the signed-in account could read. They are
 * cleared whenever the signed-in user changes, so the next account in this tab never sees them. Drafts need no clearing:
 * they are keyed by account.
 */
function clearAccountCaches(): void {
    clearPreviewCache();
    resetFavorites();
    resetUnread();
}

export function AuthProvider({ children }: { children: ReactNode }) {
    const [me, setMe] = useState<Me | null>(null);
    const [loading, setLoading] = useState(true);
    // The account the caches were filled for; null while nobody is signed in.
    const accountId = useRef<string | null>(null);

    /** Every change of the signed-in user goes through here, so the previous account's caches are gone before the next renders. */
    const applyUser = useCallback((next: Me | null) => {
        const nextId = next?.id ?? null;
        if (nextId !== accountId.current) {
            accountId.current = nextId;
            clearAccountCaches();
        }
        setMe(next);
    }, []);

    useEffect(() => {
        purgeUnownedDrafts();
    }, []);

    useEffect(() => {
        let active = true;
        api.me()
            .then((user) => {
                if (active) applyUser(user);
            })
            .catch((error: unknown) => {
                if (!(error instanceof ApiError) || error.status !== 401) {
                    // Network or server failure at boot: treat as signed out, the login page will show the real error on submit.
                    console.warn("Не вдалося перевірити сесію", error);
                }
                if (active) applyUser(null);
            })
            .finally(() => {
                if (active) setLoading(false);
            });
        return () => {
            active = false;
        };
    }, [applyUser]);

    useEffect(() => {
        const onUnauthorized = () => applyUser(null);
        window.addEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
        return () => window.removeEventListener(UNAUTHORIZED_EVENT, onUnauthorized);
    }, [applyUser]);

    const logout = useCallback(async () => {
        try {
            await api.logout();
        } finally {
            applyUser(null);
        }
    }, [applyUser]);

    const value = useMemo<AuthValue>(() => ({ me, loading, setMe: applyUser, logout }), [me, loading, applyUser, logout]);
    return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthValue {
    const value = useContext(AuthContext);
    if (!value) throw new Error("useAuth must be used inside AuthProvider");
    return value;
}

/** For components rendered only behind RequireAuth. */
export function useMe(): Me {
    const { me } = useAuth();
    if (!me) throw new Error("useMe called outside an authenticated route");
    return me;
}
