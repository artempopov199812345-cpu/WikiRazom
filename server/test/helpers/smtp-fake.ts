/** A mail server on a local port that keeps what it is given, for the digest and notification tests. */
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";

export interface SmtpFake {
    port: number;
    messages: string[];
    commands: string[];
    close(): Promise<void>;
}

/** A small SMTP server: EHLO, AUTH LOGIN, MAIL, RCPT, DATA, QUIT. Records the commands and the message bodies; knows nobody whose address starts with "gone", and relays to none that starts with "far". */
export function startSmtp(authOk = true): Promise<SmtpFake> {
    const messages: string[] = [];
    const commands: string[] = [];
    const server = createServer((sock) => {
        sock.setEncoding("utf8");
        sock.on("error", () => undefined);
        sock.write("220 fake.test ESMTP\r\n");
        let buf = "";
        let inData = false;
        let data = "";
        let authStep = 0;
        sock.on("data", (chunk: string) => {
            buf += chunk;
            let idx = buf.indexOf("\r\n");
            while (idx !== -1) {
                const line = buf.slice(0, idx);
                buf = buf.slice(idx + 2);
                idx = buf.indexOf("\r\n");
                if (inData) {
                    if (line === ".") {
                        inData = false;
                        messages.push(data);
                        data = "";
                        sock.write("250 queued\r\n");
                    } else {
                        data += `${line.startsWith("..") ? line.slice(1) : line}\r\n`;
                    }
                    continue;
                }
                commands.push(line);
                const up = line.toUpperCase();
                if (authStep === 1) {
                    authStep = 2;
                    sock.write("334 UGFzc3dvcmQ6\r\n");
                } else if (authStep === 2) {
                    authStep = 0;
                    sock.write(authOk ? "235 2.7.0 accepted\r\n" : "535 5.7.8 bad credentials\r\n");
                } else if (up.startsWith("EHLO")) {
                    sock.write("250-fake.test\r\n250 AUTH LOGIN\r\n");
                } else if (up === "AUTH LOGIN") {
                    authStep = 1;
                    sock.write("334 VXNlcm5hbWU6\r\n");
                } else if (up.startsWith("RCPT TO:<FAR")) {
                    sock.write("550 5.7.1 relaying denied\r\n");
                } else if (up.startsWith("RCPT TO:<GONE")) {
                    sock.write("550 5.1.1 no such user\r\n");
                } else if (up.startsWith("MAIL FROM") || up.startsWith("RCPT TO")) {
                    sock.write("250 ok\r\n");
                } else if (up === "DATA") {
                    inData = true;
                    sock.write("354 end with <CRLF>.<CRLF>\r\n");
                } else if (up === "QUIT") {
                    sock.write("221 bye\r\n");
                    sock.end();
                } else {
                    sock.write("502 unknown\r\n");
                }
            }
        });
    });
    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () =>
            resolve({ port: (server.address() as AddressInfo).port, messages, commands, close: () => new Promise((done) => server.close(() => done())) }),
        );
    });
}

/** Splits a raw message into its headers and the (base64) body. */
export function parseMail(raw: string): { headers: Record<string, string>; text: string } {
    const sep = raw.indexOf("\r\n\r\n");
    const head = raw.slice(0, sep);
    const headers: Record<string, string> = {};
    for (const line of head.replace(/\r\n /g, " ").split("\r\n")) {
        const i = line.indexOf(":");
        if (i > 0) headers[line.slice(0, i)] = line.slice(i + 1).trim();
    }
    const body = raw.slice(sep + 4).replace(/\r\n/g, "");
    return { headers, text: Buffer.from(body, "base64").toString("utf8") };
}

export function decodeSubject(value: string): string {
    return value.replace(/\?=\s+=\?/g, "?==?").replace(/=\?UTF-8\?B\?([^?]*)\?=/g, (_, word: string) => Buffer.from(word, "base64").toString("utf8"));
}
