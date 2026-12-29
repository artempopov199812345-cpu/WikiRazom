import { useEffect, type RefObject } from "react";
import { useNavigate } from "react-router-dom";
import { mentionedPerson } from "../../mentions";
import { appRoute } from "./links";

/**
 * Read mode: a click on a link to a page of this app goes through the router, so the link opens in the same tab.
 * Ctrl, Cmd, Shift, Alt and the middle button keep the browser's behaviour, which is a new tab. A link to a section of
 * the open page scrolls to it; a link to another page leaves the scroll to the page, which reads the hash itself.
 */
export function useInternalLinks(rootRef: RefObject<HTMLDivElement | null>, enabled: boolean): void {
    const navigate = useNavigate();

    useEffect(() => {
        const root = rootRef.current;
        if (!enabled || !root) return;

        const onClick = (event: MouseEvent) => {
            const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
            if (!(link instanceof HTMLAnchorElement) || !root.contains(link) || link.hasAttribute("download")) return;
            // A mention names a person and leads nowhere.
            if (mentionedPerson(link.getAttribute("href"))) return event.preventDefault();
            if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
            const route = appRoute(link.getAttribute("href"));
            if (!route) return;

            event.preventDefault();
            const here = window.location;
            const samePage = route.pathname === here.pathname && route.search === here.search;
            if (!samePage || route.hash !== here.hash) navigate(route.route);
            if (samePage && route.hash) scrollToSection(route.hash);
        };

        root.addEventListener("click", onClick);
        return () => root.removeEventListener("click", onClick);
    }, [rootRef, enabled, navigate]);
}

/** Scrolls to the heading (or any element) whose id is the hash, honouring reduced motion. */
function scrollToSection(hash: string): void {
    let id: string;
    try {
        id = decodeURIComponent(hash.slice(1));
    } catch {
        return;
    }
    const element = id ? document.getElementById(id) : null;
    const reduceMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    element?.scrollIntoView({ behavior: reduceMotion ? "auto" : "smooth", block: "start" });
}
