/** The mail client against a server that stops answering: every wait ends, so nothing that sends mail hangs for good. */
import { createServer, type Server, type Socket } from "node:net";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { mailFailure, sendMail, type SmtpConfig } from "../src/smtp.js";

let server: Server | undefined;
const open = new Set<Socket>();

/** Accepts connections and answers as told; with no answers it stays silent. */
async function listen(greeting: string | null, answers: Record<string, string> = {}): Promise<number> {
    server = createServer((socket) => {
        open.add(socket);
        socket.on("error", () => undefined);
        if (greeting) socket.write(`${greeting}\r\n`);
        socket.on("data", (data) => {
            const answer = answers[data.toString("latin1").trim().split(" ")[0]];
            if (answer) socket.write(`${answer}\r\n`);
        });
    });
    await new Promise<void>((done) => server!.listen(0, "127.0.0.1", done));
    return (server.address() as AddressInfo).port;
}

const send = (port: number, secure: SmtpConfig["secure"], login: Pick<SmtpConfig, "user" | "pass"> = {}) =>
    sendMail({ host: "127.0.0.1", port, secure, from: "wiki@smtp.test", timeoutMs: 150, ...login }, { to: ["a@smtp.test"], subject: "Тема", text: "Текст" });

afterEach(async () => {
    for (const socket of open) socket.destroy();
    open.clear();
    await new Promise<void>((done) => (server ? server.close(() => done()) : done()));
});

describe("a mail server that stops answering", () => {
    it("before the TLS handshake", async () => {
        await expect(send(await listen(null), "tls")).rejects.toThrow("час очікування вичерпано");
    }, 3_000);

    it("after it agreed to STARTTLS", async () => {
        await expect(send(await listen("220 hi", { EHLO: "250 ok", STARTTLS: "220 go" }), "starttls")).rejects.toThrow("час очікування вичерпано");
    }, 3_000);

    it("before its greeting", async () => {
        await expect(send(await listen(null), "none")).rejects.toThrow("час очікування вичерпано");
    }, 3_000);
});

it("names the refused step, never the login or the password sent in it", async () => {
    const base64 = (text: string) => Buffer.from(text).toString("base64");
    const failureOf = async (answers: Record<string, string>) =>
        send(await listen("220 hi", { EHLO: "250 ok", AUTH: "334 go", ...answers }), "none", { user: "wiki", pass: "secret" }).then(() => null, mailFailure);
    const refused = { reason: "SMTP-сервер відмовив", code: "AUTH 454" };
    expect(await failureOf({ [base64("wiki")]: "454 later wiki" })).toEqual(refused);
    expect(await failureOf({ [base64("wiki")]: "334 go", [base64("secret")]: "454 later secret" })).toEqual(refused);
});

it("names the reason a connection fails", async () => {
    await expect(send(1, "none")).rejects.toThrow("ECONNREFUSED");
});
