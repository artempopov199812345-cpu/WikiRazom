import { useEffect, useRef, useState } from "react";
import { useLocation, useSearchParams } from "react-router-dom";
import type { CommentDto } from "../../../api";
import type { AsyncState } from "../../../hooks";
import { readNotices } from "../../../notices";
import { notifyWarning } from "../../../notify";
import { useText } from "../../../settings/SettingsProvider";

interface LinkedCommentOptions {
    /** False while the comments are not on screen (the page is being edited): the link waits. */
    ready: boolean;
    /** Time for the panel to unfold a resolved thread before the comment is looked for. */
    delayMs: number;
    /** Scrolls to the comment and flashes it. */
    reveal: (commentId: string) => void;
}

/**
 * "?comment=<id>" links, from notifications and their mail: the comment is shown, what was told of it is read, and the
 * parameter leaves the address. Returns the comment the last link led to, for the panels to show its thread.
 */
export function useLinkedComment(comments: AsyncState<CommentDto[]>, { ready, delayMs, reveal }: LinkedCommentOptions): string | undefined {
    const ui = useText();
    const [searchParams, setSearchParams] = useSearchParams();
    const { key: visit } = useLocation();
    const wanted = searchParams.get("comment");
    // An object, so that following the same link again shows the comment again.
    const [linked, setLinked] = useState<{ id: string } | null>(null);
    const askedAgainFor = useRef<string | null>(null);
    const { data, error, loading, reload } = comments;

    useEffect(() => {
        if (!wanted || !ready || !data || loading) return;
        const isListed = data.some(({ id }) => id === wanted);
        // The list on screen may be older than the comment.
        if (!isListed && askedAgainFor.current !== wanted) {
            askedAgainFor.current = wanted;
            reload();
            return;
        }
        askedAgainFor.current = null;
        if (!isListed && error !== undefined) {
            // A list that could not be loaded proves nothing: the link stays, and following it again asks again.
            notifyWarning(ui("Відкрийте сповіщення ще раз.", "Open the notification again."), ui("Не вдалося завантажити коментар", "Could not load the comment"));
            return;
        }
        setSearchParams({}, { replace: true });
        if (isListed) setLinked({ id: wanted });
        else notifyWarning(ui("Його могли видалити.", "It may have been deleted."), ui("Коментаря немає", "No such comment"));
        readNotices({ commentId: wanted }).catch(() => undefined);
    }, [wanted, visit, ready, data, error, loading, reload, setSearchParams]);

    const revealRef = useRef(reveal);
    useEffect(() => {
        revealRef.current = reveal;
    });
    useEffect(() => {
        if (!linked) return;
        const timer = window.setTimeout(() => revealRef.current(linked.id), delayMs);
        return () => window.clearTimeout(timer);
    }, [linked, delayMs]);

    return linked?.id;
}
