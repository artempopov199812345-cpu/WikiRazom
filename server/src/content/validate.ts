/**
 * Dry-run check of Markdown content: reports problems the editor or a reader would hit, without saving anything.
 * The visibility lookup for internal links is injected and called once per check, so the helper stays pure and testable.
 */
import { chartProblem } from "./chart.js";
import { KPI_FENCE_LANG, kpiProblem } from "./kpi.js";
import { CALLOUT_KINDS, mathProblems, mermaidProblems } from "./blocks.js";
import { detailsDepthChange, opensDetails } from "./collapsible.js";
import { FenceTracker, splitLines } from "./markdown-scan.js";

export const PAGE_SIZE_WARN_BYTES = 256 * 1024;
/** Distinct page links looked up per check. Links past this are reported as unchecked, not broken. */
export const MAX_LINK_CHECKS = 200;

export interface ContentWarning {
    severity: "error" | "warning";
    code: "oversize" | "unclosed_fence" | "bad_chart" | "bad_kpi" | "bad_diagram" | "bad_math" | "unknown_callout" | "bad_collapsible" | "broken_link" | "bad_studio_link" | "unchecked_links";
    /** 1-based line of the problem, or null for whole-content problems. */
    line: number | null;
    message: string;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE_LINK = /(^|[\s(<["])\/p\/([^\s)\]>"'#?]+)/g;
const STUDIO_LINK = /\/studio\/#p-([^\s)\]>"']*)/g;
const CALLOUT_LINE = /^ {0,3}>\s?\[!([A-Za-z]+)\]/;

interface Block {
    language: string;
    body: string;
    line: number;
}

/** Fenced blocks and the lines outside them, with the 1-based line numbers the agent sees. */
function scanFences(md: string): { blocks: Block[]; outside: { text: string; line: number }[]; unclosed: number | null } {
    const lines = splitLines(md);
    const blocks: Block[] = [];
    const outside: { text: string; line: number }[] = [];
    let open: { language: string; line: number; body: string[] } | null = null;
    const fences = new FenceTracker();
    for (let index = 0; index < lines.length; index++) {
        const text = lines[index];
        const role = fences.step(text);
        if (role === "close" && open) {
            blocks.push({ language: open.language, body: open.body.join("\n"), line: open.line });
            open = null;
            continue;
        }
        if (role === "open") {
            const language = /^\s*(?:`{3,}|~{3,})\s*([^\s`]*)/.exec(text)?.[1] ?? "";
            open = { language, line: index + 1, body: [] };
            continue;
        }
        if (open) open.body.push(text);
        else outside.push({ text, line: index + 1 });
    }
    const unclosed: number | null = open ? (open as { line: number }).line : null;
    return { blocks, outside, unclosed };
}

/**
 * `visiblePageIds` gets every distinct UUID page link of the content (up to MAX_LINK_CHECKS) in one call and returns
 * the ones the reader may open. A failed lookup throws: it is not reported as a list of broken links.
 */
export async function validateContent(
    md: string,
    visiblePageIds: (ids: string[]) => Promise<ReadonlySet<string>>,
): Promise<ContentWarning[]> {
    const warnings: ContentWarning[] = [];
    const size = Buffer.byteLength(md, "utf8");
    if (size > PAGE_SIZE_WARN_BYTES) {
        warnings.push({
            severity: "warning",
            code: "oversize",
            line: null,
            message: `Сторінка завелика: ${Math.round(size / 1024)} КБ, рекомендовано до ${PAGE_SIZE_WARN_BYTES / 1024} КБ. Розбийте на підсторінки.`,
        });
    }

    const { blocks, outside, unclosed } = scanFences(md);
    if (unclosed !== null) {
        warnings.push({ severity: "error", code: "unclosed_fence", line: unclosed, message: "Блок коду не закрито: немає рядка ``` після нього" });
    }

    for (const block of blocks) {
        if (block.language === "chart") {
            let problem: string | null;
            try {
                problem = chartProblem(JSON.parse(block.body));
            } catch (err) {
                problem = `некоректний JSON: ${err instanceof Error ? err.message : "помилка розбору"}`;
            }
            if (problem) warnings.push({ severity: "error", code: "bad_chart", line: block.line, message: `Графік: ${problem}` });
        } else if (block.language === KPI_FENCE_LANG) {
            let problem: string | null;
            try {
                problem = kpiProblem(JSON.parse(block.body));
            } catch (err) {
                problem = `некоректний JSON: ${err instanceof Error ? err.message : "помилка розбору"}`;
            }
            if (problem) warnings.push({ severity: "error", code: "bad_kpi", line: block.line, message: `Ключові показники: ${problem}` });
        } else if (block.language === "mermaid") {
            for (const message of mermaidProblems(block.body)) {
                warnings.push({ severity: "error", code: "bad_diagram", line: block.line, message: `Діаграма: ${message}` });
            }
        } else if (block.language === "math") {
            for (const message of mathProblems(block.body)) {
                warnings.push({ severity: "error", code: "bad_math", line: block.line, message: `Формула: ${message}` });
            }
        }
    }

    warnings.push(...collapsibleProblems(outside));

    // Every distinct UUID link is looked up in one batch. A link that is not a UUID is broken without a lookup.
    const linkIds = new Set<string>();
    for (const { text } of outside) {
        for (const m of text.matchAll(PAGE_LINK)) if (UUID.test(m[2])) linkIds.add(m[2]);
    }
    const toCheck = [...linkIds].slice(0, MAX_LINK_CHECKS);
    const lookedUp = new Set(toCheck);
    const visible = toCheck.length > 0 ? await visiblePageIds(toCheck) : new Set<string>();
    if (linkIds.size > toCheck.length) {
        warnings.push({
            severity: "warning",
            code: "unchecked_links",
            line: null,
            message: `Перевірено лише ${toCheck.length} з ${linkIds.size} унікальних посилань /p/; решту не перевірено`,
        });
    }

    for (const { text, line } of outside) {
        const callout = CALLOUT_LINE.exec(text);
        if (callout && !(CALLOUT_KINDS as readonly string[]).includes(callout[1].toLowerCase())) {
            warnings.push({
                severity: "warning",
                code: "unknown_callout",
                line,
                message: `Невідомий тип виноски [!${callout[1]}]; доступні: NOTE, TIP, IMPORTANT, WARNING, CAUTION`,
            });
        }
        for (const m of text.matchAll(STUDIO_LINK)) {
            if (!UUID.test(m[1])) {
                warnings.push({ severity: "warning", code: "bad_studio_link", line, message: `Посилання на схему має вигляд /studio/#p-<id>: «${m[1]}»` });
            }
        }
        for (const m of text.matchAll(PAGE_LINK)) {
            const id = m[2];
            // A UUID past the cap was not looked up (reported above as unchecked). A checked UUID is fine when the reader may open it.
            if (UUID.test(id) && (!lookedUp.has(id) || visible.has(id))) continue;
            warnings.push({
                severity: "warning",
                code: "broken_link",
                line,
                message: `Посилання /p/${id} веде на сторінку, яку не видно або якої немає`,
            });
        }
    }
    return warnings;
}

const SUMMARY_LINE = /^\s*<summary[\s>]/i;

/** Collapsible blocks that do not pair up or have no <summary> right after <details>. */
function collapsibleProblems(outside: readonly { text: string; line: number }[]): ContentWarning[] {
    const warnings: ContentWarning[] = [];
    const open: number[] = [];
    outside.forEach(({ text, line }, index) => {
        if (opensDetails(text)) {
            const rest = text.replace(/^[\s\S]*?<details(?=[\s>])[^>]*>/i, "");
            let after = index + 1;
            while (after < outside.length && outside[after].text.trim() === "") after++;
            const next = outside[after];
            if (!SUMMARY_LINE.test(rest) && !(rest.trim() === "" && next && SUMMARY_LINE.test(next.text))) {
                warnings.push({ severity: "warning", code: "bad_collapsible", line, message: "Згортка без заголовка: одразу після <details> має йти <summary>Заголовок</summary>" });
            }
        }
        const change = detailsDepthChange(text);
        for (let n = 0; n < change; n++) open.push(line);
        for (let n = 0; n > change; n--) {
            if (open.pop() === undefined) warnings.push({ severity: "error", code: "bad_collapsible", line, message: "Зайвий </details>: згортку, яку він закриває, не відкрито" });
        }
    });
    for (const line of open) {
        warnings.push({ severity: "error", code: "bad_collapsible", line, message: "Згортку не закрито: немає рядка </details> після неї" });
    }
    return warnings;
}

export function formatWarnings(warnings: readonly ContentWarning[]): string {
    if (!warnings.length) return "Проблем не знайдено.";
    return warnings
        .map((w) => `- ${w.severity === "error" ? "помилка" : "попередження"} · ${w.code}${w.line ? ` · рядок ${w.line}` : ""}: ${w.message}`)
        .join("\n");
}
