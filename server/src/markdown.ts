/**
 * One canonical document format.
 *
 * The web editor (BlockNote) re-serializes markdown in its own style ("*" bullets, padded tables,
 * "***" rules, HTML -> markdown). If agents stored their own style, opening and saving a page without
 * changes would produce a noisy diff. So every content write is normalized with the same converter the
 * editor uses; normalization is stable after one pass, so the editor round-trip becomes a no-op.
 */
import { ServerBlockNoteEditor } from "@blocknote/server-util";
import { spreadBlockColors } from "./content/colors.js";
import { writeDocument } from "./content/document.js";
import { readDocument } from "./content/literal-tags.js";
import { FenceTracker } from "./content/markdown-scan.js";
import type { MarkdownPool } from "./workers/markdown-pool.js";

let editor: ServerBlockNoteEditor | undefined;
let pool: MarkdownPool | undefined;

/**
 * Above this size the BlockNote round trip is skipped: its cost grows faster than the text (on this machine a 16 KB
 * table takes about 2 s, a 50 KB table about 17 s). Larger pages are stored as written, apart from the cheap
 * canonicalisations below.
 */
export const CANONICAL_MAX_CHARS = 32 * 1024;

/** Routes the BlockNote round trip through worker threads. Without a pool (tests, scripts) it runs in-process. */
export function setMarkdownPool(next: MarkdownPool | undefined): void {
    pool = next;
}

export function markdownPool(): MarkdownPool | undefined {
    return pool;
}

export async function normalizeMarkdown(input: string): Promise<string> {
    // Line endings first: CRLF and bare CR become LF, so a CRLF-only save equals the LF text and creates no version.
    const md = input.replace(/\r\n?/g, "\n");
    if (!md.trim()) return "";
    if (md.length > CANONICAL_MAX_CHARS) return cheapCanonical(md);
    if (pool) {
        const result = await pool.run(md);
        if (result.kind === "ok") return result.value;
        if (result.kind === "timeout" || result.kind === "failed") {
            // The page is still saved, in the canonical form. The worker's failure is logged, not hidden.
            console.warn(`[markdown] конвертація не виконана (${result.kind}${result.kind === "failed" ? `: ${result.error}` : ""}), збережено канонічну форму`);
            return cheapCanonical(md);
        }
        // "unavailable": no worker can run, so convert here.
    }
    return convertMarkdown(md);
}

/** Warms the converter so the first page does not pay for loading BlockNote. */
export async function warmMarkdownConverter(): Promise<void> {
    editor ??= ServerBlockNoteEditor.create();
}

/**
 * The BlockNote round trip for line-normalized, non-empty Markdown within CANONICAL_MAX_CHARS. Also the code the worker
 * threads run, so pooled and in-process results are identical.
 */
export async function convertMarkdown(md: string): Promise<string> {
    // Callouts bypass the converter: it turns their line breaks into hard breaks and merges their paragraphs.
    const { text, callouts } = protectCallouts(md);
    try {
        editor ??= ServerBlockNoteEditor.create();
        const server = editor;
        const blocks = await server._withJSDOM(async () => readDocument(text, (source) => server.editor.tryParseMarkdownToBlocks(source)));
        const written = await server._withJSDOM(async () => writeDocument(spreadBlockColors(blocks), (run) => server.editor.blocksToMarkdownLossy(run)));
        return cheapCanonical(restoreCallouts(written, callouts));
    } catch (err) {
        // Pathological nesting (for example thousands of "> " markers) exhausts the stack inside the converter.
        if (err instanceof RangeError) return cheapCanonical(md);
        throw err;
    }
}

const QUOTE_LINE = /^ {0,3}>/;
/** "> [!TYPE]", optionally with the trailing hard-break backslash an earlier converter pass left behind. */
const CALLOUT_HEAD = /^ {0,3}> ?\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\\?[ \t]*$/i;
const CALLOUT_TOKEN = "WRZCALLOUTBLOCK";

/** Trailing whitespace, the hard-break indent and callout form: linear-time, used for every page and for large ones. */
function cheapCanonical(md: string): string {
    const lines = md.trimEnd().split("\n");
    const out: string[] = [];
    const fences = new FenceTracker();
    for (let n = 0; n < lines.length; n++) {
        const line = lines[n];
        fences.step(line);
        const inFence = fences.inside;
        if (!inFence && CALLOUT_HEAD.test(line)) {
            const block = [line];
            while (n + 1 < lines.length && QUOTE_LINE.test(lines[n + 1])) block.push(lines[++n]);
            out.push(canonicalCallout(block));
            continue;
        }
        // BlockNote writes a hard line break as a backslash, newline and one space. That space is noise outside fenced
        // code (inside it, indentation after a backslash is meaningful).
        if (!inFence && n > 0 && lines[n - 1].endsWith("\\") && line.startsWith(" ")) out.push(line.slice(1));
        else out.push(line);
    }
    return out.join("\n");
}

/**
 * GitHub-style callouts ("> [!WARNING]" then quoted lines) in one canonical form: head line with the upper-case type,
 * then each body line as "> text" (">" alone for a blank line). Leftovers of a converter pass (a trailing hard-break
 * backslash and the space it indents the next line with) are removed, so repeated normalization is stable.
 */
function canonicalCallout(lines: string[]): string {
    const type = CALLOUT_HEAD.exec(lines[0])![1].toUpperCase();
    const body = lines.slice(1).map((line) => {
        let text = line.replace(QUOTE_LINE, "");
        if (text.startsWith(" ")) text = text.slice(1);
        if (text.startsWith(" ") && !text.startsWith("  ")) text = text.slice(1);
        if (text.endsWith("\\")) text = text.slice(0, -1);
        text = text.trimEnd();
        return text ? `> ${text}` : ">";
    });
    while (body.length > 0 && body[body.length - 1] === ">") body.pop();
    return [`> [!${type}]`, ...body].join("\n");
}

/** Replaces each callout outside fenced code with a placeholder paragraph the converter keeps verbatim. */
function protectCallouts(md: string): { text: string; callouts: string[] } {
    const lines = md.split("\n");
    const out: string[] = [];
    const callouts: string[] = [];
    const fences = new FenceTracker();
    for (let n = 0; n < lines.length; n++) {
        const line = lines[n];
        fences.step(line);
        if (fences.inside || !CALLOUT_HEAD.test(line)) {
            out.push(line);
            continue;
        }
        const block = [line];
        while (n + 1 < lines.length && QUOTE_LINE.test(lines[n + 1])) block.push(lines[++n]);
        out.push("", `${CALLOUT_TOKEN}${callouts.length}`, "");
        callouts.push(canonicalCallout(block));
    }
    return { text: out.join("\n"), callouts };
}

function restoreCallouts(md: string, callouts: string[]): string {
    if (callouts.length === 0) return md;
    return md.replace(/^WRZCALLOUTBLOCK(\d+)$/gm, (token, index: string) => callouts[Number(index)] ?? token);
}
