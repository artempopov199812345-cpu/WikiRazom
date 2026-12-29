import { SegmentedControl, Text } from "@mantine/core";
import { api, type MailMode } from "../api";
import { AppPage, PageHeader, Surface } from "../components/Common";
import { NoticeList } from "../components/notices/NoticeList";
import { useAsync } from "../hooks";
import { notifyError } from "../notify";
import { useText } from "../settings/SettingsProvider";

/** Every notification of the person, and what of it is mailed to them. */
export function NotificationsPage() {
    const ui = useText();
    return (
        <AppPage width="narrow">
            <PageHeader
                title={ui("Сповіщення", "Notifications")}
                description={ui("Згадки, відповіді, запити на ознайомлення й зміни на сторінках, за якими ви стежите.", "Mentions, replies, requests to acknowledge a page, and changes on the pages you follow.")}
            />
            <Surface flush>
                <NoticeList />
            </Surface>
            <MailChoice />
        </AppPage>
    );
}

function MailChoice() {
    const ui = useText();
    const mail = useAsync(() => api.notificationMail(), []);
    const choose = async (mode: MailMode) => {
        const before = mail.data?.mail;
        mail.setData((state) => ({ ...state, mail: mode }));
        try {
            await api.setNotificationMail(mode);
        } catch (error) {
            // Only this choice is taken back: another one may have been made meanwhile.
            mail.setData((state) => (before !== undefined && state.mail === mode ? { ...state, mail: before } : state));
            notifyError(error, ui("Не вдалося змінити листи", "Could not change the mail"));
        }
    };
    const about: Record<MailMode, string> = {
        off: ui("Листи не приходять, сповіщення лишаються тут.", "No mail is sent; the notifications stay here."),
        personal: ui("Лист приходить, коли вас згадали, вам відповіли або просять ознайомитися зі сторінкою.", "You get mail when somebody mentions you, replies to you, or asks you to acknowledge a page."),
        all: ui("Лист приходить про кожне сповіщення, яке ви не прочитали тут.", "You get mail about every notification you have not read here."),
    };
    // Mail is optional: a wiki that sends none has nothing to choose.
    if (!mail.data?.available) return null;
    return (
        <Surface title={ui("Листи на пошту", "Mail")}>
            <SegmentedControl
                value={mail.data.mail}
                onChange={(value) => void choose(value as MailMode)}
                data={[
                    { value: "off", label: ui("Не надсилати", "None") },
                    { value: "personal", label: ui("Особисте", "Personal") },
                    { value: "all", label: ui("Усе", "Everything") },
                ]}
                aria-label={ui("Листи на пошту", "Mail")}
            />
            <Text size="sm" c="dimmed" mt="xs">
                {about[mail.data.mail]}
            </Text>
        </Surface>
    );
}
