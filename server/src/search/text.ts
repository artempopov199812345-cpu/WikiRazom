/**
 * Text primitives for WikiRazom search: Unicode normalization, tokenization (atoms such as emails, URLs,
 * ticket ids and version numbers stay whole), light stemming for Ukrainian and English, keyboard-layout and
 * transliteration repair, Markdown-to-plain conversion, per-document search terms and fuzzy matching.
 *
 * Everything here is pure. Every function accepts any string, including empty or hostile
 * input, and never throws. Stemming is a recall tool with known gaps (see the tests), not a morphological analyzer.
 */
import { plainTags } from "../content/inline-tags.js";
import { plainImages } from "../content/images.js";
import { readingEscapes } from "../content/text-escapes.js";

// ---------------------------------------------------------------------------
// Normalization
// ---------------------------------------------------------------------------

/** Apostrophe-like characters, all unified to the ASCII apostrophe. */
const APOSTROPHE_RE = /[’ʼ`′‘]/g;
/** ASCII and Cyrillic only: NFKC and mark folding cannot change such text except for case and "ё". */
const PLAIN_RE = /^[\x00-\x7fЀ-ӿ]*$/;
/** Combining marks, except the breve of "й" and the diaeresis of "ї" (both belong to the letter). */
const MARK_RE = /([Ѐ-ӿ])([̆̈])|\p{M}/gu;
const CONTROL_RE = /­|[​-‍﻿]/g;
const CYRILLIC_RE = /[Ѐ-ӿ]/;
const LATIN_WORD_RE = /^[a-z]+(?:'[a-z]+)*$/;

function foldMarks(s: string): string {
    return s
        .normalize("NFD")
        .replace(MARK_RE, (match: string, base: string | undefined) => (base === undefined ? "" : match))
        .normalize("NFC");
}

/**
 * Canonical search form: NFKC, lower case, one apostrophe, "ё" as "е", accents (stress marks) removed,
 * control characters removed, whitespace collapsed. "й", "ї" stay as typed.
 */
export function normalize(input: string): string {
    const raw = typeof input === "string" ? input : "";
    const folded = PLAIN_RE.test(raw) ? raw.toLowerCase() : foldMarks(raw.normalize("NFKC").toLowerCase());
    return folded
        .replace(APOSTROPHE_RE, "'")
        .replace(CONTROL_RE, "")
        .replace(/ё/g, "е")
        .replace(/\s+/g, " ")
        .trim();
}

// ---------------------------------------------------------------------------
// Tokenization
// ---------------------------------------------------------------------------

/**
 * Atom alternation in priority order: URL, email, file name, version number, ticket id, word. Words may contain
 * internal apostrophes (all variants) and hyphens. The `i` flag makes file extensions match in any case.
 * It is only run at positions where a word is followed by an atom character (see scanTokens), so it is
 * never the hot loop.
 */
const ATOM_ALTS =
    /https?:\/\/[^\s<>"\]]+|[\p{L}\p{N}_.+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)+|[\p{L}\p{N}_-]+\.(?:pdf|docx?|xlsx?|pptx?|csv|txt|md|png|jpe?g|gif|svg|zip|json|ya?ml|log|sql|tsx?|jsx?|py|exe|msi|html?)(?![\p{L}\p{N}])|v?\p{N}+(?:\.\p{N}+)+|\p{L}{2,}[-_]\p{N}+(?![\p{L}\p{N}])|[\p{L}\p{N}\p{M}]+(?:[-'’ʼ‘′`][\p{L}\p{N}\p{M}]+)*/iu;
const ATOM_STICKY_RE = new RegExp(ATOM_ALTS.source, "iuy");

export interface TokenSpan {
    /** Raw text as found in the input (not normalized). */
    text: string;
    start: number;
    end: number;
}

/** Word characters by UTF-16 code unit: letters, digits and combining marks (astral letters are not word characters). */
function isWordCode(c: number): boolean {
    if (c < 0x80) return (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
    if (c >= 0x400 && c <= 0x4ff) return true;
    if (c >= 0x300 && c <= 0x36f) return true;
    return c > 0xff && WORD_CHAR_RE.test(String.fromCharCode(c));
}
const WORD_CHAR_RE = /[\p{L}\p{N}\p{M}]/u;

/** Apostrophe variants and hyphen: joiners inside a word when a word character follows. */
function isJoiner(c: number): boolean {
    return c === 0x2d || c === 0x27 || c === 0x2019 || c === 0x2bc || c === 0x2018 || c === 0x2032 || c === 0x60;
}

/** Characters after a word that may start an atom: @ . : / _ and backslash. */
function isAtomFollower(c: number): boolean {
    return c === 0x40 || c === 0x2e || c === 0x3a || c === 0x2f || c === 0x5f || c === 0x5c;
}

function wordRunEnd(src: string, i: number): number {
    let j = i;
    while (j < src.length && isWordCode(src.charCodeAt(j))) j++;
    return j;
}

/**
 * Raw token spans with offsets in the input. A word is a run of word characters with internal joiners. A word
 * followed by an atom character is re-scanned with the atom alternation (email, URL, file name, version, ticket),
 * so atoms stay whole. Used by the snippet builder to highlight the original text.
 */
export function scanTokens(input: string): TokenSpan[] {
    const src = typeof input === "string" ? input : "";
    const out: TokenSpan[] = [];
    const n = src.length;
    let i = 0;
    while (i < n) {
        if (!isWordCode(src.charCodeAt(i))) {
            i++;
            continue;
        }
        const start = i;
        let end = wordRunEnd(src, i);
        while (end + 1 < n && isJoiner(src.charCodeAt(end)) && isWordCode(src.charCodeAt(end + 1))) {
            end = wordRunEnd(src, end + 1);
        }
        if (end < n && isAtomFollower(src.charCodeAt(end))) {
            ATOM_STICKY_RE.lastIndex = start;
            const m = ATOM_STICKY_RE.exec(src);
            if (m !== null && m[0].length > 0) {
                out.push({ text: m[0], start, end: start + m[0].length });
                i = start + m[0].length;
                continue;
            }
        }
        out.push({ text: src.slice(start, end), start, end });
        i = end;
    }
    return out;
}

/** Plain text that normalize() leaves unchanged apart from case: ASCII and Cyrillic, no "ё" and no backtick. */
const PLAIN_TOKEN_RE = /^[\x00-\x7fЀ-ӿ]*$/;
const PLAIN_TOKEN_SPECIAL_RE = /[`Ёё]/;

function normalizeToken(raw: string): string {
    const t = raw.charCodeAt(0) === 0x68 || raw.charCodeAt(0) === 0x48 ? stripUrlPunctuation(raw) : raw;
    if (PLAIN_TOKEN_RE.test(t) && !PLAIN_TOKEN_SPECIAL_RE.test(t)) return t.toLowerCase();
    return normalize(t);
}

function stripUrlPunctuation(raw: string): string {
    return /^https?:/i.test(raw) ? raw.replace(/[.,;:!?)\]]+$/, "") : raw;
}

/**
 * Normalized tokens of a text. Words are returned in canonical form; atoms (see isAtom) are returned whole.
 * Punctuation-only input yields an empty list.
 */
export function tokenize(input: string): string[] {
    const out: string[] = [];
    for (const span of scanTokens(input)) {
        const t = normalizeToken(span.text);
        if (t) out.push(t);
    }
    return out;
}

/**
 * An atom is a token that must not be stemmed: anything with a digit, "@", "/", ":", ".", "_" or a backslash
 * (ticket ids, versions, emails, URLs, file names, dates).
 */
export function isAtom(token: string): boolean {
    return /[0-9@/:._\\]/.test(token);
}

// ---------------------------------------------------------------------------
// Stemming
// ---------------------------------------------------------------------------

/**
 * Ukrainian suffixes as [suffix, minimum stem length], longest first. The first suffix that fits is removed once.
 * A verb infinitive ("-ти", "-ть") needs a 4-letter stem, so "звіти" falls through to "-и" and keeps "звіт".
 */
const UK_SUFFIXES: [string, number][] = [
    ["ання", 3], ["ення", 3],
    ["ностями", 3], ["ностях", 3], ["ностям", 3], ["ностей", 3], ["ності", 3], ["ність", 3], ["ністю", 3],
    ["ість", 3], ["ості", 3], ["істю", 3],
    ["ами", 3], ["ями", 3], ["ими", 3], ["іми", 3], ["ові", 3], ["еві", 3], ["ого", 3], ["ому", 3],
    ["ах", 3], ["ях", 3], ["ам", 3], ["ям", 3], ["ою", 3], ["ею", 3], ["єю", 3], ["ої", 3], ["ій", 3], ["ий", 3], ["ів", 3],
    ["ом", 3], ["ем", 3], ["ей", 3],
    // Verb infinitives and reflexives need a vowel before "-ти"/"-ть": "проекти" and "документи" are nouns.
    ["ться", 4], ["ати", 4], ["яти", 4], ["ити", 4], ["іти", 4], ["ути", 4], ["ети", 4],
    ["ать", 4], ["ять", 4], ["ить", 4], ["іть", 4], ["уть", 4], ["еть", 4],
    ["а", 3], ["я", 3], ["у", 3], ["ю", 3], ["и", 3], ["і", 3], ["ї", 3], ["е", 3], ["є", 3], ["о", 3], ["ь", 3], ["й", 3],
];
UK_SUFFIXES.sort((a, b) => b[0].length - a[0].length);

/** Letters folded before comparison: і, ї -> и (vowel alternation), є -> е, ґ -> г. */
const UK_FOLD = new Map<string, string>([
    ["і", "и"], ["ї", "и"], ["є", "е"], ["ґ", "г"],
]);

/**
 * Light Ukrainian stemmer. Strips one inflection suffix, folds the і/и and є/е alternations, and maps a final
 * "ц" to "к" and "з" to "г" (сторінці -> сторінк, як сторінка). Apostrophes are dropped (п'ятниця -> пятниц).
 * Known gaps: suppletive or fleeting-vowel forms ("помилок" vs "помилка") and -уй/-ув verb pairs do not meet;
 * the query side covers the latter with prefix matching.
 */
function stemUk(word: string): string {
    const w = word.replace(/'/g, "");
    let s = w;
    for (const [suffix, min] of UK_SUFFIXES) {
        if (w.length - suffix.length >= min && w.endsWith(suffix)) {
            s = w.slice(0, w.length - suffix.length);
            break;
        }
    }
    s = s.replace(/[іїєґ]/g, (c) => UK_FOLD.get(c) ?? c);
    const last = s.slice(-1);
    if (last === "ц") s = `${s.slice(0, -1)}к`;
    else if (last === "з") s = `${s.slice(0, -1)}г`;
    return s;
}

/** Derivational endings that carry a Latin noun to its base (applied once, after inflection). */
const EN_DERIVATIONS: [string, string][] = [
    ["ational", "ate"],
    ["ization", "ize"],
    ["ation", "ate"],
    ["ment", ""],
    ["ness", ""],
];

function hasVowel(s: string): boolean {
    return /[aeiou]/.test(s);
}

/** Drops one doubled final consonant ("stopp" -> "stop"), except l, s, z. */
function undouble(s: string): string {
    const n = s.length;
    if (n >= 2 && s[n - 1] === s[n - 2] && !/[lsz]/.test(s[n - 1])) return s.slice(0, -1);
    return s;
}

/**
 * Light Porter-style English stemmer: plurals, -ing, -ed, a few derivations, final "e". Input is lower case
 * Latin letters with optional internal apostrophes.
 */
export function stemEn(word: string): string {
    let w = word.replace(/'s$/, "").replace(/'/g, "");
    if (w.length <= 3) return w;
    if (w.endsWith("sses")) w = w.slice(0, -2);
    else if (w.endsWith("ies") && w.length > 4) w = `${w.slice(0, -3)}y`;
    else if (/(ch|sh|x|z)es$/.test(w)) w = w.slice(0, -2);
    else if (w.endsWith("s") && !/(ss|us)$/.test(w)) w = w.slice(0, -1);

    if (w.endsWith("ing") && w.length - 3 >= 3 && hasVowel(w.slice(0, -3))) {
        w = undouble(w.slice(0, -3));
    } else if (w.endsWith("ed") && w.length - 2 >= 3 && hasVowel(w.slice(0, -2))) {
        w = undouble(w.slice(0, -2));
    }

    for (const [suffix, replacement] of EN_DERIVATIONS) {
        if (w.length - suffix.length >= 3 && w.endsWith(suffix)) {
            w = w.slice(0, w.length - suffix.length) + replacement;
            break;
        }
    }
    if (w.length > 3 && w.endsWith("e")) w = w.slice(0, -1);
    return w;
}

/** Stems one alphabetic part (no hyphen): Cyrillic by the Ukrainian rules, Latin by the English rules. */
function stemPart(part: string): string {
    if (part.length < 3) return part;
    if (CYRILLIC_RE.test(part)) return stemUk(part);
    if (LATIN_WORD_RE.test(part)) return stemEn(part);
    return part;
}

const STEM_CACHE = new Map<string, string>();
const STEM_CACHE_LIMIT = 50_000;

/**
 * Stem of a normalized word. Picks the rules by script; atoms are returned unchanged; a hyphenated compound
 * ("e-mail", "кіт-друг") stems each part. Results are cached per process.
 */
export function stem(word: string): string {
    const key = typeof word === "string" ? word : "";
    const hit = STEM_CACHE.get(key);
    if (hit !== undefined) return hit;
    if (key.length < 3 || isAtom(key)) return key;
    const out = key.includes("-") ? key.split("-").map(stemPart).join("-") : stemPart(key);
    if (STEM_CACHE.size >= STEM_CACHE_LIMIT) STEM_CACHE.clear();
    STEM_CACHE.set(key, out);
    return out;
}

// ---------------------------------------------------------------------------
// Keyboard layout (ЙЦУКЕН <-> QWERTY)
// ---------------------------------------------------------------------------

/** Ukrainian ЙЦУКЕН letter for each key of a US QWERTY layout (the Ukrainian layout keys, unshifted). */
const EN_TO_UK_ENTRIES: [string, string][] = [
    ["q", "й"], ["w", "ц"], ["e", "у"], ["r", "к"], ["t", "е"], ["y", "н"], ["u", "г"], ["i", "ш"], ["o", "щ"], ["p", "з"],
    ["[", "х"], ["]", "ї"], ["a", "ф"], ["s", "і"], ["d", "в"], ["f", "а"], ["g", "п"], ["h", "р"], ["j", "о"], ["k", "л"],
    ["l", "д"], [";", "ж"], ["'", "є"], ["\\", "ґ"], ["z", "я"], ["x", "ч"], ["c", "с"], ["v", "м"], ["b", "и"],
    ["n", "т"], ["m", "ь"], [",", "б"], [".", "ю"], ["/", "."], ["`", "'"],
];
const EN_TO_UK = new Map<string, string>(EN_TO_UK_ENTRIES);
const UK_TO_EN = new Map<string, string>(EN_TO_UK_ENTRIES.map(([en, uk]) => [uk, en]));
// The Ukrainian apostrophe is its own character, not the backtick key.
UK_TO_EN.set("'", "'");

function convertLayout(s: string, map: Map<string, string>): string {
    let out = "";
    for (const c of s) out += map.get(c) ?? c;
    return out;
}

const EN_VOWEL_RE = /[aeiou]/;
const UK_VOWEL_RE = /[аеиіоуяєюї]/;
const EN_BIGRAMS = new Set([
    "th", "he", "in", "er", "an", "re", "on", "at", "en", "nd", "ti", "es", "or", "te", "of", "ed", "is", "it", "al", "ar",
    "st", "to", "nt", "ng", "se", "ha", "as", "ou", "io", "le", "ve", "co", "me", "de", "hi", "ri", "ro", "ic", "ne", "ea",
    "ra", "ce", "li", "ch", "ll", "be", "ma", "si", "om", "ur", "el", "lo",
]);
const UK_BIGRAMS = new Set([
    "ст", "на", "ро", "ко", "по", "ов", "ни", "ти", "ра", "ні", "ан", "ен", "ос", "ті", "ль", "ої", "ат", "ий", "ів", "ом",
    "ол", "ли", "ка", "ва", "то", "пр", "ри", "ві", "іт", "ін", "ер", "ад", "ме", "ну", "те", "ію", "ія", "ич", "ец", "ак",
    "ту", "бо", "ин", "ви", "ко", "ла", "ск", "ів", "ни",
]);

/**
 * Rough plausibility of a word in a language: vowel share in [0.25, 0.6] scores 1, plus the share of common
 * bigrams. Used only to decide whether a layout or transliteration conversion is worth trying.
 */
function plausibility(word: string, lang: "en" | "uk"): number {
    const chars = [...word];
    let letters = 0;
    let vowels = 0;
    for (const c of chars) {
        if (!/\p{L}/u.test(c)) continue;
        letters++;
        if ((lang === "en" ? EN_VOWEL_RE : UK_VOWEL_RE).test(c)) vowels++;
    }
    if (letters < 2) return 0;
    const ratio = vowels / letters;
    let score = ratio >= 0.25 && ratio <= 0.6 ? 1 : 0;
    const bigrams = lang === "en" ? EN_BIGRAMS : UK_BIGRAMS;
    let hits = 0;
    let pairs = 0;
    for (let i = 0; i + 1 < word.length; i++) {
        pairs++;
        if (bigrams.has(word.slice(i, i + 2))) hits++;
    }
    if (pairs > 0) score += hits / pairs;
    return score;
}

/**
 * Repairs a word typed with the wrong keyboard layout: Latin letters typed for Ukrainian ("ljcnegb" -> "доступи")
 * or Cyrillic typed for English ("руддщ" -> "hello"). The conversion is returned only when the converted word is
 * clearly more plausible than the original; otherwise the normalized input comes back unchanged.
 */
export function layoutFix(input: string): string {
    const s = normalize(input);
    const latin = (s.match(/[a-z]/g) ?? []).length;
    const cyrillic = (s.match(/[Ѐ-ӿ]/g) ?? []).length;
    if (latin === 0 && cyrillic === 0) return s;
    if (latin >= cyrillic) {
        const converted = convertLayout(s, EN_TO_UK);
        return plausibility(converted, "uk") > plausibility(s, "en") + 0.5 ? converted : s;
    }
    const converted = convertLayout(s, UK_TO_EN);
    return plausibility(converted, "en") > plausibility(s, "uk") + 0.5 ? converted : s;
}

// ---------------------------------------------------------------------------
// Transliteration (Ukrainian, KMU 2010 scheme, approximate reverse)
// ---------------------------------------------------------------------------

const TO_LATIN = new Map<string, string>([
    ["а", "a"], ["б", "b"], ["в", "v"], ["г", "h"], ["ґ", "g"], ["д", "d"], ["е", "e"], ["ж", "zh"], ["з", "z"],
    ["и", "y"], ["і", "i"], ["ї", "i"], ["й", "i"], ["к", "k"], ["л", "l"], ["м", "m"], ["н", "n"], ["о", "o"],
    ["п", "p"], ["р", "r"], ["с", "s"], ["т", "t"], ["у", "u"], ["ф", "f"], ["х", "kh"], ["ц", "ts"], ["ч", "ch"],
    ["ш", "sh"], ["щ", "shch"], ["ь", ""], ["'", ""], ["є", "ie"], ["ю", "iu"], ["я", "ia"],
]);
/** Word-initial forms of the letters that change at the start of a word. */
const TO_LATIN_START = new Map<string, string>([["є", "ye"], ["ї", "yi"], ["ю", "yu"], ["я", "ya"]]);

/** Longest first: "shch" must win over "sh" and "ch". */
const FROM_LATIN_MULTI: [string, string][] = [
    ["shch", "щ"], ["sch", "щ"], ["zh", "ж"], ["kh", "х"], ["ch", "ч"], ["sh", "ш"], ["ts", "ц"],
    ["yu", "ю"], ["ya", "я"], ["yi", "ї"], ["ye", "е"], ["ie", "є"], ["iu", "ю"], ["ia", "я"],
];
const FROM_LATIN_SINGLE = new Map<string, string>([
    ["a", "а"], ["b", "б"], ["v", "в"], ["w", "в"], ["h", "г"], ["g", "г"], ["d", "д"], ["e", "е"], ["z", "з"],
    ["y", "и"], ["i", "і"], ["j", "й"], ["k", "к"], ["c", "к"], ["q", "к"], ["l", "л"], ["m", "м"], ["n", "н"],
    ["o", "о"], ["p", "п"], ["r", "р"], ["s", "с"], ["t", "т"], ["u", "у"], ["f", "ф"], ["x", "кс"],
]);

function toLatin(s: string): string {
    const chars = [...s];
    let out = "";
    for (let i = 0; i < chars.length; i++) {
        const c = chars[i];
        const atStart = i === 0 || !/[\p{L}\p{M}']/u.test(chars[i - 1]);
        out += (atStart ? TO_LATIN_START.get(c) : undefined) ?? TO_LATIN.get(c) ?? c;
    }
    return out;
}

function toCyrillic(s: string): string {
    let out = "";
    let i = 0;
    outer: while (i < s.length) {
        for (const [lat, cyr] of FROM_LATIN_MULTI) {
            if (s.startsWith(lat, i)) {
                out += cyr;
                i += lat.length;
                continue outer;
            }
        }
        const c = s[i];
        if (c !== "'") out += FROM_LATIN_SINGLE.get(c) ?? c;
        i++;
    }
    return out;
}

/**
 * Transliteration. "toLatin": Ukrainian -> Latin (KMU 2010). "toCyrillic": Latin -> Ukrainian, approximate
 * (the reverse is not unique: "y" is "и", "h" and "g" are "г", "ye" is "е"). The input is normalized first.
 */
export function translit(input: string, direction: "toLatin" | "toCyrillic" = "toLatin"): string {
    const s = normalize(input);
    return direction === "toLatin" ? toLatin(s) : toCyrillic(s);
}

// ---------------------------------------------------------------------------
// Markdown and per-document terms
// ---------------------------------------------------------------------------

/**
 * Markdown to plain text for indexing and snippets. Images keep their alt text, links keep text and URL, code
 * keeps its content, HTML tags, heading, list and quote markers and emphasis marks are removed. Callout markers
 * ("> [!WARNING]") and the bodies of chart, mermaid and math blocks are left out. A kpi block keeps its words.
 */
export function markdownToPlain(markdown: string): string {
    return readingEscapes(typeof markdown === "string" ? markdown : "", marksToPlain);
}

function marksToPlain(src: string): string {
    // Links and tags are handled by linear scans: the regular expressions for them rescan the rest of the text at
    // every "[" or "<", which is quadratic on hostile input (a 100 KB page of "[" took seconds).
    const text = dropTags(replaceLinks(plainTags(plainImages(dropFenceBodies(src))).replace(CALLOUT_MARKER_RE, "").replace(/```[^\n]*/g, " ")))
        .replace(/^\s{0,3}#{1,6}\s+/gm, "")
        .replace(/^\s*>+\s?/gm, "")
        .replace(/^\s*(?:[-*+]|\d+[.)])\s+/gm, "")
        .replace(/^\s*\|?(?:\s*:?-{3,}:?\s*\|)+\s*$/gm, " ")
        .replace(/[|`]/g, " ")
        .replace(/\*\*|__|~~|\*/g, "");
    return dropEdgeUnderscores(text).replace(/\s+/g, " ").trim();
}

const isSpaceChar = (c: string): boolean => /\s/.test(c);

/** GitHub callout marker at the start of a quote line ("> [!WARNING]"), with the hard-break backslash some converters leave. */
const CALLOUT_MARKER_RE = /^[ \t]*>+[ \t]*\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\\?[ \t]*/gm;
/** Fenced blocks whose body is a drawing or a formula: noise in plain text, so the body is left out. */
const NOISE_FENCE_LANGS: ReadonlySet<string> = new Set(["chart", "mermaid", "math"]);
/** Key indicators: the body is JSON, but its labels, figures and notes are words a reader searches for. */
const KPI_FENCE_LANG = "kpi";
const KPI_TEXT_KEYS = ["label", "value", "unit", "delta", "caption"] as const;

/**
 * Words of a kpi body: the labels, figures, changes and notes, item after item. Lenient, so a body that is not a
 * complete spec still gives the text it has; empty when the body is not JSON. Mirrors server/src/content/kpi.ts.
 */
export function kpiSearchText(body: string): string {
    let raw: unknown;
    try {
        raw = JSON.parse(body);
    } catch {
        return "";
    }
    const items = typeof raw === "object" && raw !== null && Array.isArray((raw as { items?: unknown }).items) ? (raw as { items: unknown[] }).items : [];
    return items
        .flatMap((item) => {
            if (typeof item !== "object" || item === null) return [];
            // A figure written as a JSON number is read as the editor reads it: as its text.
            return KPI_TEXT_KEYS.map((key) => (item as Record<string, unknown>)[key])
                .filter((value) => typeof value === "string" || (typeof value === "number" && Number.isFinite(value)))
                .map((value) => String(value));
        })
        .join(" ");
}
const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})([^\n]*)$/;
const FENCE_CLOSE_RE = /^ {0,3}(`{3,}|~{3,})[ \t\r]*$/;

function closesFence(line: string, marker: string): boolean {
    const close = FENCE_CLOSE_RE.exec(line);
    return close !== null && close[1][0] === marker[0] && close[1].length >= marker.length;
}

/**
 * Removes the fence lines of every fenced block, and the whole body of a chart, mermaid or math block. A kpi body is
 * replaced by its words (kpiSearchText). One pass over the lines: a fence that never closes runs to the end of the
 * text, as in CommonMark. Linear in the input size.
 */
function dropFenceBodies(src: string): string {
    if (!src.includes("```") && !src.includes("~~~")) return src;
    const lines = src.split("\n");
    const out: string[] = [];
    for (let i = 0; i < lines.length; i++) {
        const open = FENCE_OPEN_RE.exec(lines[i]);
        if (open === null) {
            out.push(lines[i]);
            continue;
        }
        const marker = open[1];
        const lang = (open[2].trim().split(/\s+/)[0] ?? "").toLowerCase();
        let end = i + 1;
        while (end < lines.length && !closesFence(lines[end], marker)) end++;
        if (lang === KPI_FENCE_LANG) out.push(kpiSearchText(lines.slice(i + 1, end).join("\n")));
        else if (!NOISE_FENCE_LANGS.has(lang)) for (let k = i + 1; k < end; k++) out.push(lines[k]);
        // The closing line (if any) is consumed with the block.
        i = end;
    }
    return out.join("\n");
}

/**
 * Images keep their alt text, links keep their text and URL ("text url"). One left-to-right pass, linear in the input:
 * a "[" that has no "]" after it, or a "](" that has no ")" after it, ends the scan, since no later "[" can succeed.
 */
function replaceLinks(s: string): string {
    let out = "";
    let last = 0;
    let i = s.indexOf("[");
    while (i !== -1) {
        const close = s.indexOf("]", i + 1);
        if (close === -1) break;
        if (s[close + 1] !== "(") {
            // Every "[" before `close` shares this "]" and fails the same way: resume after it.
            i = s.indexOf("[", close + 1);
            continue;
        }
        let j = close + 2;
        while (j < s.length && isSpaceChar(s[j])) j++;
        let k = j;
        while (k < s.length && s[k] !== ")" && !isSpaceChar(s[k])) k++;
        const end = s.indexOf(")", k);
        if (end === -1) break;
        const image = i > last && s[i - 1] === "!";
        const text = s.slice(i + 1, close);
        out += s.slice(last, image ? i - 1 : i) + (image ? text : `${text} ${s.slice(j, k)}`);
        last = end + 1;
        i = s.indexOf("[", last);
    }
    return out + s.slice(last);
}

/** HTML tags (an opening or closing tag: "<" [/] letter ... ">") become a space. Linear, like replaceLinks. */
function dropTags(s: string): string {
    let out = "";
    let last = 0;
    let i = s.indexOf("<");
    while (i !== -1) {
        let j = i + 1;
        if (s[j] === "/") j++;
        if (j < s.length && /[a-zA-Z]/.test(s[j])) {
            const gt = s.indexOf(">", j + 1);
            if (gt === -1) break; // no ">" left: no later tag can close either
            out += `${s.slice(last, i)} `;
            last = gt + 1;
            i = s.indexOf("<", last);
        } else {
            i = s.indexOf("<", i + 1);
        }
    }
    return out + s.slice(last);
}

/** Underscores at the start or the end of a word are emphasis and go; underscores inside a word stay. Linear. */
function dropEdgeUnderscores(s: string): string {
    let out = "";
    let i = 0;
    while (i < s.length) {
        if (s[i] !== "_") {
            out += s[i];
            i++;
            continue;
        }
        let j = i;
        while (j < s.length && s[j] === "_") j++;
        const atStart = i === 0 || isSpaceChar(s[i - 1]);
        const atEnd = j === s.length || isSpaceChar(s[j]);
        if (!atStart && !atEnd) out += s.slice(i, j);
        i = j;
    }
    return out;
}

export interface DocumentTerms {
    /** Space-joined unique stems of title, body and extra text, for to_tsvector('simple', ...). */
    stems: string;
    /** Space-joined unique stems of the title only. */
    titleStems: string;
    /** Distinct normalized words (letters only, 3 to 64 characters) for the typo dictionary. */
    terms: string[];
}

/** Stems a token contributes to the index: the stem itself, plus the parts of a hyphenated compound. */
function indexStems(token: string): string[] {
    if (isAtom(token)) return [token];
    if (!token.includes("-")) return [stem(token)];
    return [stem(token), ...token.split("-").filter((p) => p !== "").map(stem)];
}

/**
 * Words of 3 to 64 characters. search_terms.term is a btree primary key, and PostgreSQL rejects an entry over about
 * 2.7 KB: one longer word fails the whole dictionary write (at boot, in the backfill, the server would not start).
 * No real word comes close to 64 characters.
 */
const TYPO_TERM_RE = /^[\p{L}\p{M}'-]{3,64}$/u;

/** True for a word that the typo dictionary holds (letters only, 3 to 64 characters). Other words are never corrected. */
export function isTypoWord(word: string): boolean {
    return TYPO_TERM_RE.test(word);
}

/** Index terms of one document. The title is indexed separately so the SQL side can weight it. */
export function searchDocument(title: string, body: string, extra?: string): DocumentTerms {
    const titleTokens = tokenize(markdownToPlain(typeof title === "string" ? title : ""));
    const bodyTokens = tokenize(markdownToPlain(typeof body === "string" ? body : ""));
    const extraTokens = typeof extra === "string" && extra !== "" ? tokenize(markdownToPlain(extra)) : [];
    const stems = new Set<string>();
    const titleStems = new Set<string>();
    const terms = new Set<string>();
    for (const t of titleTokens) {
        for (const s of indexStems(t)) {
            stems.add(s);
            titleStems.add(s);
        }
    }
    for (const t of [...bodyTokens, ...extraTokens]) {
        for (const s of indexStems(t)) stems.add(s);
        if (!isAtom(t) && TYPO_TERM_RE.test(t)) terms.add(t);
    }
    for (const t of titleTokens) if (!isAtom(t) && TYPO_TERM_RE.test(t)) terms.add(t);
    return {
        stems: [...stems].join(" "),
        titleStems: [...titleStems].join(" "),
        terms: [...terms],
    };
}

// ---------------------------------------------------------------------------
// Fuzzy matching
// ---------------------------------------------------------------------------

/**
 * Optimal string alignment distance (Damerau-Levenshtein with adjacent transpositions). Returns `max + 1` as soon
 * as the distance is known to exceed `max`, so a bounded call costs O(max * length).
 */
export function damerauLevenshtein(a: string, b: string, max = Number.POSITIVE_INFINITY): number {
    const s = String(a);
    const t = String(b);
    if (s === t) return 0;
    const n = s.length;
    const m = t.length;
    const cutoff = max + 1;
    if (Math.abs(n - m) > max) return cutoff;
    if (n === 0 || m === 0) {
        const len = Math.max(n, m);
        return len > max ? cutoff : len;
    }
    let prev2 = new Array<number>(m + 1).fill(0);
    let prev = new Array<number>(m + 1);
    let cur = new Array<number>(m + 1);
    for (let j = 0; j <= m; j++) prev[j] = j;
    for (let i = 1; i <= n; i++) {
        cur[0] = i;
        let rowMin = cur[0];
        for (let j = 1; j <= m; j++) {
            const cost = s.charCodeAt(i - 1) === t.charCodeAt(j - 1) ? 0 : 1;
            let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
            if (i > 1 && j > 1 && s.charCodeAt(i - 1) === t.charCodeAt(j - 2) && s.charCodeAt(i - 2) === t.charCodeAt(j - 1)) {
                v = Math.min(v, prev2[j - 2] + 1);
            }
            cur[j] = v;
            if (v < rowMin) rowMin = v;
        }
        if (rowMin > max) return cutoff;
        [prev2, prev, cur] = [prev, cur, prev2];
    }
    const d = prev[m];
    return d > max ? cutoff : d;
}

/**
 * "Did you mean" candidates from a dictionary of normalized words. The maximum distance grows with the term length
 * (1 up to 4 characters, 2 up to 9, else 3). Ranked by distance, then by frequency (when given), then alphabetically.
 * An exact match is never suggested.
 */
export function suggestCorrections(
    term: string,
    dictionary: Iterable<string>,
    max = 3,
    frequency?: ReadonlyMap<string, number> | ((word: string) => number),
): string[] {
    const t = normalize(term);
    if (!t || max < 1) return [];
    const maxDistance = t.length <= 4 ? 1 : t.length <= 9 ? 2 : 3;
    const freqOf: (w: string) => number =
        typeof frequency === "function" ? frequency : frequency ? (w) => frequency.get(w) ?? 0 : () => 0;
    const found: { word: string; dist: number; freq: number }[] = [];
    const seen = new Set<string>();
    for (const word of dictionary) {
        if (typeof word !== "string" || word === t || seen.has(word)) continue;
        if (Math.abs(word.length - t.length) > maxDistance) continue;
        seen.add(word);
        const dist = damerauLevenshtein(t, word, maxDistance);
        if (dist <= maxDistance) found.push({ word, dist, freq: freqOf(word) });
    }
    found.sort((x, y) => x.dist - y.dist || y.freq - x.freq || (x.word < y.word ? -1 : x.word > y.word ? 1 : 0));
    return found.slice(0, max).map((f) => f.word);
}
