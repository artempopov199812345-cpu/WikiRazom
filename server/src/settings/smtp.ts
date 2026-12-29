import type { SmtpConfig } from "../smtp.js";
import type { SettingsStore } from "./store.js";

/** Who the wiki's mail comes from; empty while nobody is set. */
export const mailSender = (store: Pick<SettingsStore, "get">): string => store.get("digest.smtpFrom").trim() || store.get("digest.smtpUser").trim();

/**
 * The mail server of the settings; undefined while no host is set. Port 465 means TLS unless the encryption was chosen, and
 * a port nobody has set is the usual one of the encryption.
 */
export function smtpSettings(store: Pick<SettingsStore, "get" | "source">): SmtpConfig | undefined {
    const host = store.get("digest.smtpHost").trim();
    if (!host) return undefined;
    const port = store.get("digest.smtpPort");
    const mode = store.get("digest.smtpTls");
    const isImplicitTls = mode === "tls" || (port === 465 && store.source("digest.smtpTls") === "default");
    return {
        host,
        port: store.source("digest.smtpPort") === "default" ? undefined : port,
        secure: isImplicitTls ? "tls" : mode === "none" ? "none" : "starttls",
        user: store.get("digest.smtpUser").trim() || undefined,
        pass: store.get("digest.smtpPassword") ?? undefined,
        from: mailSender(store),
    };
}
