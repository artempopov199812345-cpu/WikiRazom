import { Alert } from "@mantine/core";
import { IconAlertCircle, IconMail } from "@tabler/icons-react";
import { systemLabel } from "../../../api";
import { formatDateTime } from "../../../format";
import { useAsync } from "../../../hooks";
import { settingsApi } from "../../../settings/api";
import { useText } from "../../../settings/SettingsProvider";

interface MailStateProps {
    /** The saved choice to mail people. */
    enabled: boolean;
    labelOf: (key: string) => string;
    /** Asks again when any of these changes. */
    after: unknown[];
}

/** Above the mail settings: whether the wiki can mail people, what it still needs, and why the last letter failed. */
export function MailState({ enabled, labelOf, after }: MailStateProps) {
    const ui = useText();
    const { data } = useAsync(() => settingsApi.mailStatus(), after);
    if (!data) return null;
    const { missing, failure } = data;
    return (
        <>
            {(missing.length > 0 || !enabled) && (
                <Alert color={enabled ? "orange" : "gray"} variant="light" radius="md" className="settings-result" icon={<IconMail size={18} />}>
                    {!enabled && `${ui("Листів людям вікі не надсилає, сповіщення є на дзвіночку.", "The wiki sends people no mail; notifications are on the bell.")} `}
                    {missing.length > 0
                        ? `${ui("Щоб листи пішли, заповніть", "To send mail, fill in")}: ${missing.map(labelOf).join(", ")}.`
                        : ui("Усе заповнено: надішліть собі тестовий лист і ввімкніть «Надсилати сповіщення поштою».", "Everything is filled in: send yourself a test letter and turn on “Mail notifications”.")}
                </Alert>
            )}
            {enabled && failure && (
                <Alert color="red" variant="light" radius="md" className="settings-result" icon={<IconAlertCircle size={18} />} title={ui("Останній лист не надіслано", "The last letter was not sent")}>
                    {formatDateTime(failure.at)}: {systemLabel(failure.reason)}
                    {failure.code && ` (${failure.code})`}
                </Alert>
            )}
        </>
    );
}
