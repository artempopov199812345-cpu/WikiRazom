/** Confluence directory exports for tests (server/src/import/confluence/directory.ts). */
/** "Пароль-123" as Confluence stores it. */
export const HASH = "{PKCS5S2}AAECAwQFBgcICQoLDA0OD6iDYt+pvWQhDLbuoTKZGShfWGfO7MzvLuCKnxT+lbmT";

/** A Digital Signature record as Confluence keeps it: the app's JSON in an XStream string. */
export const signatureRecord = (record: Record<string, unknown>): string =>
    `<string>${JSON.stringify(record).replace(/&/g, "&amp;").replace(/"/g, "&quot;").replace(/</g, "&lt;")}</string>`;

/** A directory export, one JSON object per line, as the query in docs/import-confluence.md writes it. */
export function directoryExport(
    users: [string, string | null, Record<string, unknown>?][],
    members: [string, string][],
    permissions: [string | null, string, string | null, string | null][],
    favourites: [string, string][] = [],
    signatures: Record<string, unknown>[] = [],
    watches: { username: string; pageId?: string; space?: string }[] = [],
): string {
    return [
        ...users.map(([username, email, more]) => ({ kind: "user", username, userKey: `key-${username}`, email, name: username.toUpperCase(), active: "T", credential: HASH, lastLogin: null, ...more })),
        ...members.map(([group, username]) => ({ kind: "member", group, username })),
        ...permissions.map(([space, type, group, username]) => ({ kind: "permission", space, type, group, username })),
        ...favourites.map(([username, pageId]) => ({ kind: "favourite", username, pageId })),
        ...watches.map(({ username, pageId = null, space = null }) => ({ kind: "watch", username, pageId, space })),
        ...signatures.map((record) => ({ kind: "signature", value: signatureRecord(record) })),
    ]
        .map((line) => JSON.stringify(line))
        .join("\n");
}
