import { useEffect, useRef } from "react";
import { useLocation } from "react-router-dom";

/**
 * A notification of the page already on screen is about something newer than it shows: `reload` runs once for each such
 * visit, as soon as the page is `ready` (not being edited).
 */
export function useNoticeVisit(ready: boolean, reload: () => void): void {
    const { key: visit, state } = useLocation();
    const shownVisit = useRef(visit);
    useEffect(() => {
        if (!ready || shownVisit.current === visit) return;
        shownVisit.current = visit;
        if ((state as { notice?: boolean } | null)?.notice) reload();
    }, [visit, state, ready]);
}
