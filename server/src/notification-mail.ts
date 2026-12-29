/**
 * Mail for notifications (docs/notifications.md): one letter for each notification whose person wants it and has not read
 * it here yet. Mail is optional: it is off until an administrator fills in the mail server, a sender and the public address
 * the links need, and turns it on.
 */
import { noticeHref, noticeText } from "./content/notice-text.js";
import { plainMentions } from "./content/mentions.js";
import type { Db } from "./db.js";
import { trimTrailingSlashes } from "./digest.js";
import { type DueMail, dropDueMail, takeDueMail } from "./notifications.js";
import type { MailFailure, MailStatus } from "./contract.js";
import { getSetting, setSetting } from "./settings.js";
import type { SettingKey, SettingsStore } from "./settings/index.js";
import { mailSender, smtpSettings } from "./settings/smtp.js";
import { bareAddress, isPlainAddress, isRecipientFailure, mailFailure, type MailMessage, sendMail, type SmtpConfig } from "./smtp.js";

export const MAIL_INTERVAL_MS = 30_000;
/** After this many failures in a row, whoever the letters were for, the rest waits for the next pass. */
const FAILURES_IN_A_ROW = 3;
const FAILURE_KEY = "notifications.mailFailure";

interface NoticeMail {
    smtp: SmtpConfig;
    /** Public address without a trailing slash. */
    publicUrl: string;
    workspace: string;
    language: "uk" | "en";
}

const publicUrlOf = (settings: SettingsStore): string => trimTrailingSlashes(settings.get("general.publicUrl").trim());

/** The settings to fill in before people can be mailed. */
function missingForMail(settings: SettingsStore): SettingKey[] {
    const missing: SettingKey[] = [];
    if (!smtpSettings(settings)) missing.push("digest.smtpHost");
    // An SMTP login that is no address cannot stand in for the sender.
    if (!isPlainAddress(bareAddress(mailSender(settings)))) missing.push("digest.smtpFrom");
    if (!publicUrlOf(settings)) missing.push("general.publicUrl");
    return missing;
}

export async function mailStatus(db: Db, settings: SettingsStore): Promise<MailStatus> {
    return { missing: missingForMail(settings), failure: await getSetting<MailFailure>(db, FAILURE_KEY) };
}

/** Keeps the last failure for the administrators; null once a letter has gone out. */
export const rememberMailFailure = (db: Db, failure: MailFailure | null): Promise<void> => setSetting(db, FAILURE_KEY, failure);

/** How the wiki sends notifications now; undefined when it cannot, or an administrator turned them off. */
export function noticeMailFrom(settings: SettingsStore): NoticeMail | undefined {
    const smtp = smtpSettings(settings);
    if (!smtp || !settings.get("notifications.mailEnabled") || missingForMail(settings).length > 0) return undefined;
    return { smtp, publicUrl: publicUrlOf(settings), workspace: settings.get("general.workspaceName"), language: settings.get("general.language") === "en" ? "en" : "uk" };
}

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

export function noticeMessage({ to, notice, body }: Pick<DueMail, "to" | "notice" | "body">, mail: Omit<NoticeMail, "smtp">): MailMessage {
    const say = (uk: string, en: string): string => (mail.language === "en" ? en : uk);
    const what = say(...noticeText(notice.kind, notice.actor?.name ?? null, notice.changes));
    const title = notice.title || say("Без назви", "Untitled");
    const text = [
        `${what}: ${title}`,
        ...(notice.spaceName ? [`${say("Простір", "Space")}: ${notice.spaceName}`] : []),
        ...(body ? ["", plainMentions(body)] : []),
        "",
        `${mail.publicUrl}${noticeHref(notice)}`,
        "",
        `${say("Про що надсилати листи, обирають тут", "Choose what is mailed to you here")}: ${mail.publicUrl}/notifications`,
    ];
    return { to: [to], subject: oneLine(`[${mail.workspace}] ${what}: ${title}`), text: text.join("\n") };
}

/** Sends due mail every MAIL_INTERVAL_MS. Runs in one process, like the webhook dispatcher; passes do not overlap. */
export class NotificationMailer {
    private timer: NodeJS.Timeout | null = null;
    private pass: Promise<number> | null = null;
    private stopping = false;

    constructor(
        private readonly db: Db,
        private readonly settings: SettingsStore,
        private readonly onError: (err: unknown) => void = (err) => console.error("[mail] сповіщення не надіслано:", err instanceof Error ? err.message : err),
    ) {}

    start(): void {
        if (this.timer) return;
        this.timer = setInterval(() => void this.tick().catch(this.onError), MAIL_INTERVAL_MS);
        this.timer.unref();
    }

    /** Stops after the letter being sent; what is left is sent after the next start. */
    stop(): void {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
        this.stopping = true;
    }

    /** Resolves when the pass in progress has ended. */
    async idle(): Promise<void> {
        await Promise.allSettled([this.pass]);
    }

    /** One pass; a call during a pass joins it. Returns how many letters were sent. */
    tick(): Promise<number> {
        this.pass ??= this.sendDue().finally(() => {
            this.pass = null;
        });
        return this.pass;
    }

    private async sendDue(): Promise<number> {
        let sent = 0;
        let failures = 0;
        let last: MailFailure | null | undefined;
        while (!this.stopping && failures < FAILURES_IN_A_ROW) {
            // Asked again for each letter: mail may be turned off, or corrected, while a long queue is being sent.
            const mail = noticeMailFrom(this.settings);
            if (!mail) {
                await dropDueMail(this.db);
                break;
            }
            const due = await takeDueMail(this.db);
            if (!due) break;
            if (due === "skip") continue;
            try {
                await sendMail(mail.smtp, noticeMessage(due, mail));
            } catch (err) {
                // The next attempt is already set (takeDueMail).
                if (!isRecipientFailure(err)) failures++;
                last = { at: new Date().toISOString(), ...mailFailure(err) };
                this.onError(err);
                continue;
            }
            await due.sent();
            failures = 0;
            last = null;
            sent++;
        }
        if (last !== undefined) await rememberMailFailure(this.db, last);
        return sent;
    }
}
