import { useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { Button } from "@mantine/core";
import { IconBell } from "@tabler/icons-react";
import { noticeHref, noticeText } from "../../../../server/src/content/notice-text.js";
import { api, type NotificationDto } from "../../api";
import { formatDateTime } from "../../format";
import { useAsync } from "../../hooks";
import { readNotices, useUnread } from "../../notices";
import { notifyError } from "../../notify";
import { useText } from "../../settings/SettingsProvider";
import { ActorAvatar } from "../ActorAvatar";
import { EmptyState, ErrorAlert, LoadingLines } from "../Common";
import { formatShortTime } from "../home/shortTime";
import { withPageIcon } from "../page/PageEmoji";

interface NoticeListProps {
    /** Called when a notification is followed: the bell closes its panel. */
    onOpen?: () => void;
    /** Shown beside "Прочитати все": the panel's title, or a link to the whole list. */
    head?: ReactNode;
}

/** The person's notifications, newest first. Following one marks it read and opens the page, the comment or the proposal. */
export function NoticeList({ onOpen, head }: NoticeListProps) {
    const ui = useText();
    const list = useAsync(() => api.listNotifications(), []);
    const unread = useUnread();
    const [busy, setBusy] = useState(false);

    const run = async (action: () => Promise<void>, failure: string) => {
        setBusy(true);
        try {
            await action();
        } catch (error) {
            notifyError(error, failure);
        } finally {
            setBusy(false);
        }
    };
    const showRead = (isRead: (notice: NotificationDto) => boolean) =>
        list.setData((shown) => ({ ...shown, items: shown.items.map((notice) => (isRead(notice) ? { ...notice, read: true } : notice)) }));

    const items = list.data?.items ?? [];
    const readAll = () =>
        run(async () => {
            // Only what is on screen: something that has come since is shown first, not read unseen.
            const newest = items[0];
            const left = newest && (await readNotices({ until: newest.at }));
            showRead(() => true);
            if (left !== 0) list.reload();
        }, ui("Не вдалося позначити прочитаним", "Could not mark as read"));
    const loadMore = (cursor: string) =>
        run(async () => {
            const more = await api.listNotifications(cursor);
            // A notification that gathered another change meanwhile has moved up: it is not listed twice.
            list.setData(({ items }) => ({ items: [...items, ...more.items.filter(({ id }) => !items.some((shown) => shown.id === id))], next: more.next }));
        }, ui("Не вдалося завантажити сповіщення", "Could not load the notifications"));
    const open = (notice: NotificationDto) => {
        onOpen?.();
        if (notice.read) return;
        showRead(({ id }) => id === notice.id);
        // The page opens either way, and the next count corrects the bell.
        readNotices({ ids: [notice.id] }).catch(() => undefined);
    };

    const next = list.data?.next;
    let body: ReactNode;
    if (list.error !== undefined && !list.data) body = <ErrorAlert error={list.error} title={ui("Не вдалося завантажити сповіщення", "Could not load the notifications")} />;
    else if (!list.data) body = <LoadingLines rows={4} />;
    else if (items.length === 0) {
        body = (
            <EmptyState
                icon={<IconBell size={24} stroke={1.7} />}
                title={ui("Сповіщень немає", "No notifications")}
                description={ui("Тут з'являться згадки, відповіді й зміни на сторінках, за якими ви стежите.", "Mentions, replies and changes on the pages you follow appear here.")}
            />
        );
    } else {
        body = (
            <ul className="notice-list">
                {items.map((notice) => (
                    <NoticeRow key={notice.id} notice={notice} onOpen={open} />
                ))}
            </ul>
        );
    }

    return (
        <>
            <div className="notice-head">
                {head ?? <span />}
                <Button variant="subtle" color="gray" size="xs" disabled={busy || (unread === 0 && items.every(({ read }) => read))} onClick={() => void readAll()}>
                    {ui("Прочитати все", "Mark all as read")}
                </Button>
            </div>
            <div className={list.data && items.length > 0 ? undefined : "notice-state"}>{body}</div>
            {next && (
                <div className="notice-more">
                    <Button variant="subtle" color="gray" size="xs" loading={busy} onClick={() => void loadMore(next)}>
                        {ui("Показати ще", "Show more")}
                    </Button>
                </div>
            )}
        </>
    );
}

function NoticeRow({ notice, onOpen }: { notice: NotificationDto; onOpen: (notice: NotificationDto) => void }) {
    const ui = useText();
    return (
        <li>
            {/* `notice` tells a page already on screen to load what the notification is about. */}
            <Link to={noticeHref(notice)} state={{ notice: true }} className={`list-row notice-row${notice.read ? "" : " is-unread"}`} onClick={() => onOpen(notice)}>
                <ActorAvatar actor={notice.actor} size="md" tooltip={null} />
                <div className="notice-body">
                    <div className="notice-text">{ui(...noticeText(notice.kind, notice.actor?.name ?? null, notice.changes))}</div>
                    <div className="notice-title">{withPageIcon(notice.icon, notice.title || ui("Без назви", "Untitled"))}</div>
                    {notice.excerpt && <div className="notice-excerpt">{notice.excerpt}</div>}
                    <div className="notice-meta">
                        {notice.spaceName && <span>{notice.spaceName}</span>}
                        <time dateTime={notice.at} title={formatDateTime(notice.at)}>
                            {formatShortTime(notice.at)}
                        </time>
                    </div>
                </div>
                {!notice.read && (
                    <span className="notice-dot">
                        <span className="sr-only">{ui("Не прочитано", "Unread")}</span>
                    </span>
                )}
            </Link>
        </li>
    );
}
