/**
 * Minimal SMTP client for the digest and the notifications: implicit TLS (port 465), STARTTLS (587) or plain (25, local
 * tests only). AUTH LOGIN only. Ported from studio/lib/smtp.js and rewritten around a reply queue, so no response is lost
 * between a write and the read that follows it.
 */
import { randomUUID } from "node:crypto";
import { connect as netConnect, type Socket, isIP } from "node:net";
import { connect as tlsConnect, type TLSSocket } from "node:tls";

export type SmtpSecurity = "tls" | "starttls" | "none";

export interface SmtpConfig {
    host: string;
    port?: number;
    secure: SmtpSecurity;
    user?: string;
    pass?: string;
    /** Sender, e.g. "WikiRazom <wiki@example.com>" or a bare address. */
    from: string;
    /** Idle timeout for every socket operation. Default 30 s. */
    timeoutMs?: number;
}

export interface MailMessage {
    to: string[];
    subject: string;
    text: string;
    html?: string;
}

/** The server refused a command. The message quotes its reply, so it is for the log; pages show `mailFailure`. */
class SmtpRefusal extends Error {
    constructor(
        readonly step: string,
        readonly reply: Reply,
    ) {
        super(`SMTP ${reply.code}: ${reply.text.slice(0, 200)}`);
    }
}

class InvalidRecipient extends Error {}

/** Replies about the mailbox itself. The same codes also refuse to relay (enhanced code 5.7), which concerns every letter. */
const NO_MAILBOX = [501, 550, 551, 553];

/** The letter failed because of whom it was for: the next one may well go through. */
export const isRecipientFailure = (err: unknown): boolean =>
    err instanceof InvalidRecipient ||
    (err instanceof SmtpRefusal && err.step === "RCPT" && NO_MAILBOX.includes(err.reply.code) && !/\b5\.7\.|relay/i.test(err.reply.text));

/** Why a letter was not sent, for an administrator: neither the server's own words nor a password are in it. */
export function mailFailure(err: unknown): { reason: string; code: string | null } {
    if (err instanceof SmtpRefusal) {
        return err.reply.code === 535
            ? { reason: "SMTP-сервер не прийняв логін або пароль", code: "535" }
            : { reason: "SMTP-сервер відмовив", code: `${err.step} ${err.reply.code}` };
    }
    const { code, message } = err as NodeJS.ErrnoException;
    return code ? { reason: "Не вдалося з'єднатися з SMTP-сервером", code } : { reason: message, code: null };
}

interface Reply {
    code: number;
    text: string;
}

const CRLF = "\r\n";

/** A header line may have 998 characters (RFC 5322) and an encoded word 75 (RFC 2047), which leaves it 45 bytes of text. */
const PLAIN_HEADER_MAX = 900;
const ENCODED_WORD_BYTES = 45;

/** A header value: plain ASCII as it is, anything else, or longer than a line, as encoded words on lines of their own. */
export function encodeHeader(value: string): string {
    if (/^[\x20-\x7e]*$/.test(value) && value.length <= PLAIN_HEADER_MAX) return value;
    const words = [""];
    for (const char of value) {
        if (Buffer.byteLength(words[words.length - 1] + char) > ENCODED_WORD_BYTES) words.push("");
        words[words.length - 1] += char;
    }
    return words.map((word) => `=?UTF-8?B?${Buffer.from(word, "utf8").toString("base64")}?=`).join(`${CRLF} `);
}

const b64 = (s: string): string => Buffer.from(s, "utf8").toString("base64").replace(/.{76}/g, "$&" + CRLF);

/** The address inside "Name <addr>", or the value itself. indexOf instead of a regex: linear on hostile input. */
export const bareAddress = (value: string): string => {
    const open = value.indexOf("<");
    const close = open === -1 ? -1 : value.indexOf(">", open + 1);
    return (close > open + 1 ? value.slice(open + 1, close) : value).trim();
};

/** "Name <addr>" with the name encoded; a bare address as it is. */
const senderHeader = (from: string): string => {
    const open = from.indexOf("<");
    return open > 0 ? `${encodeHeader(from.slice(0, open).trim())} ${from.slice(open)}` : from;
};

const LABEL = "[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?";
export const ADDRESS_PATTERN = `^[A-Za-z0-9!#$%&'*+/=?^_\`{|}~-]+(?:\\.[A-Za-z0-9!#$%&'*+/=?^_\`{|}~-]+)*@${LABEL}(?:\\.${LABEL})*$`;
const ADDRESS = new RegExp(ADDRESS_PATTERN);

/** A single bare addr-spec ("name@domain"): no display name, no comma, no whitespace, no CR/LF. */
export const isPlainAddress = (value: string): boolean => value.length <= 254 && ADDRESS.test(value);

function assertLine(value: string, what: string): void {
    if (/[\r\n]/.test(value)) throw new Error(`SMTP: переноси рядків заборонені у полі «${what}»`);
}

export function buildMessage(from: string, to: string[], msg: Pick<MailMessage, "subject" | "text" | "html">): string {
    const boundary = `b${randomUUID().replace(/-/g, "")}`;
    const head = [
        `From: ${senderHeader(from)}`,
        `To: ${to.join(", ")}`,
        `Subject: ${encodeHeader(msg.subject)}`,
        "MIME-Version: 1.0",
        `Date: ${new Date().toUTCString()}`,
        `Message-ID: <${randomUUID()}@wikirazom>`,
    ];
    if (msg.html) {
        return head
            .concat([
                `Content-Type: multipart/alternative; boundary="${boundary}"`,
                "",
                `--${boundary}`,
                "Content-Type: text/plain; charset=UTF-8",
                "Content-Transfer-Encoding: base64",
                "",
                b64(msg.text),
                `--${boundary}`,
                "Content-Type: text/html; charset=UTF-8",
                "Content-Transfer-Encoding: base64",
                "",
                b64(msg.html),
                `--${boundary}--`,
                "",
            ])
            .join(CRLF);
    }
    return head.concat(["Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", b64(msg.text), ""]).join(CRLF);
}

/** The name a certificate is checked against. TLS sends only names, so a server given by its IP address is asked for none. */
const tlsName = (host: string): { host: string; servername?: string } => (isIP(host) ? { host } : { host, servername: host });

class SmtpSession {
    private sock: Socket | TLSSocket;
    private buf = "";
    private pending: string[] = [];
    private readonly replies: Reply[] = [];
    private readonly waiters: { resolve: (r: Reply) => void; reject: (e: Error) => void }[] = [];
    private failure: Error | null = null;

    constructor(
        sock: Socket | TLSSocket,
        private readonly timeoutMs: number,
    ) {
        this.sock = sock;
        this.attach(sock);
    }

    private attach(sock: Socket | TLSSocket): void {
        sock.setEncoding("utf8");
        sock.setTimeout(this.timeoutMs, () => this.abort(new Error("SMTP: час очікування вичерпано")));
        sock.on("data", (chunk: string) => {
            this.buf += chunk;
            this.parse();
        });
        sock.on("error", (err) => this.fail(err));
        sock.on("close", () => this.fail(new Error("SMTP: з'єднання закрито")));
    }

    private parse(): void {
        let idx = this.buf.indexOf(CRLF);
        while (idx !== -1) {
            const line = this.buf.slice(0, idx);
            this.buf = this.buf.slice(idx + 2);
            this.pending.push(line);
            // The last line of a reply is "NNN text" (or a bare "NNN"); "NNN-text" continues it.
            if (/^\d{3}( |$)/.test(line)) {
                const reply: Reply = { code: Number(line.slice(0, 3)), text: this.pending.join("\n") };
                this.pending = [];
                const waiter = this.waiters.shift();
                if (waiter) waiter.resolve(reply);
                else this.replies.push(reply);
            }
            idx = this.buf.indexOf(CRLF);
        }
    }

    private fail(err: Error): void {
        if (this.failure) return;
        this.failure = err;
        for (const w of this.waiters.splice(0)) w.reject(err);
    }

    abort(err: Error): void {
        this.fail(err);
        this.sock.destroy();
    }

    next(): Promise<Reply> {
        const queued = this.replies.shift();
        if (queued) return Promise.resolve(queued);
        if (this.failure) return Promise.reject(this.failure);
        return new Promise((resolve, reject) => this.waiters.push({ resolve, reject }));
    }

    /** `step` names the command in a refusal; the lines that carry the login are given one of their own. */
    async command(line: string, expected: number[], step = line.split(" ", 1)[0]): Promise<Reply> {
        this.sock.write(`${line}${CRLF}`);
        return this.expect(expected, step);
    }

    async expect(expected: number[], step: string): Promise<Reply> {
        const reply = await this.next();
        if (!expected.includes(reply.code)) throw new SmtpRefusal(step, reply);
        return reply;
    }

    write(data: string): void {
        this.sock.write(data);
    }

    /** Upgrades the plain socket after a 220 reply to STARTTLS. Reply queue is reset: the server sends nothing before the handshake. */
    async startTls(host: string): Promise<void> {
        const plain = this.sock;
        plain.removeAllListeners("data");
        plain.removeAllListeners("error");
        plain.removeAllListeners("close");
        plain.removeAllListeners("timeout");
        const secure = tlsConnect({ socket: plain, ...tlsName(host) });
        this.buf = "";
        this.pending = [];
        this.replies.length = 0;
        this.sock = secure;
        this.attach(secure);
        await this.connected("secureConnect");
    }

    /** Waits until the socket is connected. A socket that times out only closes, so that ends the wait too. */
    connected(event: "connect" | "secureConnect"): Promise<void> {
        return new Promise((resolve, reject) => {
            this.sock.once(event, () => resolve());
            this.sock.once("close", () => reject(this.failure));
        });
    }

    close(): void {
        this.sock.end();
        this.sock.destroy();
    }
}

async function openSession(cfg: SmtpConfig, timeoutMs: number): Promise<SmtpSession> {
    const tlsMode = cfg.secure === "tls";
    const raw: Socket | TLSSocket = tlsMode
        ? tlsConnect({ port: cfg.port ?? 465, ...tlsName(cfg.host) })
        : netConnect({ host: cfg.host, port: cfg.port ?? (cfg.secure === "starttls" ? 587 : 25) });
    const session = new SmtpSession(raw, timeoutMs);
    await session.connected(tlsMode ? "secureConnect" : "connect");
    return session;
}

/**
 * Sends one message. Each recipient must be one plain address: a comma-joined string is refused rather than
 * split here, so every envelope RCPT TO is exactly one address the caller meant. Checked before any connection.
 */
export async function sendMail(cfg: SmtpConfig, msg: MailMessage): Promise<void> {
    const recipients = msg.to.map((r) => r.trim()).filter(Boolean);
    if (recipients.length === 0) throw new Error("SMTP: немає отримувачів");
    assertLine(cfg.from, "From");
    assertLine(msg.subject, "Subject");
    for (const r of recipients) {
        if (!isPlainAddress(r)) throw new InvalidRecipient("SMTP: некоректна адреса отримувача: переноси рядків, коми й пробіли заборонені, одна адреса на елемент");
    }
    const timeoutMs = cfg.timeoutMs ?? 30_000;
    const message = buildMessage(cfg.from, recipients, msg).replace(/(^|\r\n)\./g, "$1..") + `${CRLF}.${CRLF}`;
    const session = await openSession(cfg, timeoutMs);
    try {
        const greeting = await session.next();
        if (greeting.code !== 220) throw new Error("SMTP: сервер не привітався");
        await session.command("EHLO wikirazom", [250]);
        if (cfg.secure === "starttls") {
            await session.command("STARTTLS", [220]);
            await session.startTls(cfg.host);
            await session.command("EHLO wikirazom", [250]);
        }
        if (cfg.user) {
            await session.command("AUTH LOGIN", [334]);
            await session.command(Buffer.from(cfg.user).toString("base64"), [334], "AUTH");
            await session.command(Buffer.from(cfg.pass ?? "").toString("base64"), [235], "AUTH");
        }
        await session.command(`MAIL FROM:<${bareAddress(cfg.from)}>`, [250]);
        for (const rcpt of recipients) await session.command(`RCPT TO:<${rcpt}>`, [250, 251]);
        await session.command("DATA", [354]);
        session.write(message);
        await session.expect([250], "DATA");
        await session.command("QUIT", [221]).catch(() => undefined);
    } finally {
        session.close();
    }
}
