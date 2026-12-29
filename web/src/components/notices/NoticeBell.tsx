import { useState } from "react";
import { Link } from "react-router-dom";
import { ActionIcon, Popover } from "@mantine/core";
import { IconBell } from "@tabler/icons-react";
import { useUnread } from "../../notices";
import { useText } from "../../settings/SettingsProvider";
import { NoticeList } from "./NoticeList";

/** The server counts at most this many (UNREAD_MAX in server/src/notifications.ts). */
const COUNT_SHOWN_MAX = 99;

/** The bell with the unread count: opens the list beside it, or the notifications page where there is no room (`asLink`). */
export function NoticeBell({ asLink = false }: { asLink?: boolean }) {
    const ui = useText();
    const unread = useUnread();
    const [opened, setOpened] = useState(false);
    const shown = unread > COUNT_SHOWN_MAX ? `${COUNT_SHOWN_MAX}+` : String(unread);
    const label = unread > 0 ? ui(`Сповіщення, непрочитаних: ${shown}`, `Notifications, unread: ${shown}`) : ui("Сповіщення", "Notifications");
    const icon = (
        <>
            <IconBell size={18} />
            {unread > 0 && (
                <span className="nav-count notice-count" aria-hidden>
                    {shown}
                </span>
            )}
        </>
    );
    const look = { variant: "subtle", color: "gray", className: "notice-bell", "aria-label": label } as const;
    if (asLink) {
        return (
            <ActionIcon {...look} size="lg" component={Link} to="/notifications">
                {icon}
            </ActionIcon>
        );
    }
    const close = () => setOpened(false);
    return (
        <Popover opened={opened} onChange={setOpened} width={380} position="bottom-start" shadow="md" trapFocus returnFocus>
            <Popover.Target>
                <ActionIcon {...look} size="md" title={label} onClick={() => setOpened((isOpen) => !isOpen)}>
                    {icon}
                </ActionIcon>
            </Popover.Target>
            <Popover.Dropdown p={0} className="notice-panel" aria-label={ui("Сповіщення", "Notifications")}>
                <NoticeList
                    onOpen={close}
                    head={
                        <Link to="/notifications" className="notice-all" onClick={close}>
                            {ui("Усі сповіщення", "All notifications")}
                        </Link>
                    }
                />
            </Popover.Dropdown>
        </Popover>
    );
}
