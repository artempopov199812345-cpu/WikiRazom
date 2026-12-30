import { describe, expect, it } from "vitest";
import { IMPORT_LABELS } from "../src/import/confluence/labels.js";
import { defaultMacros } from "../src/import/confluence/macros.js";
import { imagesSizedByHeight, type StorageContext, storageToMarkdown } from "../src/import/confluence/storage.js";
import { StorageParseError } from "../src/import/confluence/xml.js";
import { normalizeMarkdown } from "../src/markdown.js";

// Invented content: no page, file or person here comes from a real wiki.
const SOURCE_URL = "https://wiki.example.test/pages/viewpage.action?pageId=100";

const ctx = (extra: Partial<StorageContext> = {}): StorageContext => ({
    pageHref: (ref) => (ref.title === "Довідник" && (ref.spaceKey ?? "DOC") === "DOC" ? "/p/page1" : undefined),
    sourcePageHref: (ref) => `https://wiki.example.test/display/${ref.spaceKey ?? "DOC"}/${encodeURIComponent(ref.title)}`,
    attachmentHref: (ref) => (ref.fileName === "plan.png" && !ref.page ? "/api/attachments/att1" : ref.page?.title === "Довідник" ? "/api/attachments/att2" : undefined),
    userName: (ref) => (ref.userKey === "u1" ? "Олена Тест" : undefined),
    attachments: [{ fileName: "plan.png", href: "/api/attachments/att1" }],
    sourceUrl: SOURCE_URL,
    labels: IMPORT_LABELS.uk,
    ...extra,
});

const convert = (storage: string, extra?: Partial<StorageContext>) => storageToMarkdown(storage, ctx(extra));
const md = (storage: string, extra?: Partial<StorageContext>): string => convert(storage, extra).markdown;
const macro = (name: string, inner = ""): string => `<ac:structured-macro ac:name="${name}">${inner}</ac:structured-macro>`;
const param = (name: string, value: string): string => `<ac:parameter ac:name="${name}">${value}</ac:parameter>`;
const body = (html: string): string => `<ac:rich-text-body>${html}</ac:rich-text-body>`;

describe("text and structure", () => {
    it("moves headings down one level, since the page title is the top heading", () => {
        expect(md("<h1>Вступ</h1><h2>Деталі</h2><h6>Дрібниця</h6>")).toBe("## Вступ\n\n### Деталі\n\n###### Дрібниця");
    });

    it("keeps inline formatting with spaces outside the markers", () => {
        expect(md("<p>Це <strong>жирний </strong>і <em>курсив</em>, <s>старе</s>, <u>підкреслене</u>.</p>")).toBe(
            "Це **жирний** і *курсив*, ~~старе~~, <u>підкреслене</u>.",
        );
    });

    it("keeps the underline of a cell stored as HTML, and none in a comment", () => {
        expect(md('<table><tbody><tr><td colspan="2"><u>План</u></td></tr><tr><td>1</td><td>2</td></tr></tbody></table>')).toContain('<td colspan="2"><u>План</u></td>');
        expect(md("<p><u>План</u></p>", { withoutHtml: true })).toBe("План");
    });

    it("keeps the colour of text by the wiki's palette, outside emphasis and images, and drops near-black shades", async () => {
        const red = '<span style="color: rgb(255,0,0);">';
        expect(md(`<p>Це ${red} <strong>дуже</strong> важливо </span>і <span style="color: rgb(23,43,77);">звичайно</span>.</p>`)).toBe('Це <span style="color: red">**дуже** важливо</span> і звичайно.');
        expect(md(`<h2>${red}Розділ</span></h2>`)).toBe('### <span style="color: red">Розділ</span>');
        expect(md(`<p>${red}а<ac:image><ri:attachment ri:filename="plan.png"/></ac:image>б</span></p>`)).toBe(
            '<span style="color: red">а</span>\n\n![plan.png](/api/attachments/att1)\n\n<span style="color: red">б</span>',
        );
        expect(md(`<p>${red}текст</span></p>`, { withoutHtml: true })).toBe("текст");
        const nested = md(`<p>${red}а <span style="background-color: #ffff00">б <span style="color: rgb(0,0,255)">в</span></span></span></p>`);
        expect(await normalizeMarkdown(nested)).toBe('<span style="color: red">а </span><span style="color: red; background-color: yellow">б </span><span style="color: blue; background-color: yellow">в</span>');
    });

    it("escapes characters that would become Markdown syntax", () => {
        expect(md("<p>a*b_c [x] &lt;tag&gt; ~ `q` \\</p>")).toBe("a\\*b\\_c \\[x\\] \\<tag\\> \\~ \\`q\\` \\\\");
    });

    it("escapes a paragraph line that would start a list, heading or rule", () => {
        expect(md("<p>1. не список<br/>- і не пункт<br/># не заголовок</p><p>---</p>")).toBe(
            "1\\. не список\\\n\\- і не пункт\\\n\\# не заголовок\n\n\\---",
        );
    });

    it("resolves HTML entities and keeps unknown ones as text", () => {
        expect(md("<p>a&nbsp;b &mdash; c &amp; d &bogus; &notit;</p>")).toBe("a b — c & d \\&bogus; \\&notit;");
    });

    it("keeps entity names written as text from turning into characters", () => {
        expect(md("<p>Пишіть &amp;nbsp; або &amp;#169;</p>")).toBe("Пишіть \\&nbsp; або \\&#169;");
    });

    it("keeps a trailing hash of a heading and lone list or heading markers", () => {
        expect(md("<h2>Задача #</h2><p>-</p><p>#</p><p>1.</p>")).toBe("### Задача \\#\n\n\\-\n\n\\#\n\n1\\.");
    });

    it("puts a line break at the edge of bold text outside the markers", () => {
        expect(md("<p><strong>Назва<br/></strong>далі</p>")).toBe("**Назва**\\\nдалі");
    });

    it("renders inline code with a fence longer than its backticks", () => {
        expect(md("<p><code>a*b</code> <code>x`y</code></p>")).toBe("`a*b` ``x`y``");
    });

    it("keeps line breaks as hard breaks and folds whitespace", () => {
        expect(md("<p>  перший   рядок<br/>  другий  </p>")).toBe("перший рядок\\\nдругий");
    });

    it("renders lists, nested lists and multi-paragraph items", () => {
        const html = "<ul><li>один<ul><li>вкладений</li></ul></li><li><p>два</p><p>продовження</p></li></ul><ol><li>перший</li><li>другий</li></ol>";
        expect(md(html)).toBe("- один\n  - вкладений\n- два продовження\n\n1. перший\n2. другий");
    });

    it("keeps a list the old editor nested beside the items: it belongs to the item before it", () => {
        expect(md("<ol><li><strong>Каси</strong>:</li><ul><li>Перевірте</li><ol><li>глибше</li></ol></ul>\n<li>Далі</li></ol>")).toBe("1. **Каси**:\n   - Перевірте\n     1. глибше\n2. Далі");
        expect(md("<ul><ul><li>перший</li></ul><li>другий</li></ul>")).toBe("- перший\n- другий");
        expect(md("<ul>поза пунктом<li>пункт</li></ul>")).toBe("- поза пунктом\n- пункт");
        expect(md("<ul>\n<li>один</li>\n<li>два</li>\n</ul>")).toBe("- один\n- два");
    });

    it("renders quotes, rules, preformatted text and layout cells", () => {
        const html =
            "<blockquote><p>цитата</p></blockquote><hr/><pre>x = 1</pre>" +
            "<ac:layout><ac:layout-section><ac:layout-cell><p>ліва</p></ac:layout-cell><ac:layout-cell><p>права</p></ac:layout-cell></ac:layout-section></ac:layout>";
        expect(md(html)).toBe("> цитата\n\n---\n\n```\nx = 1\n```\n\nліва\n\nправа");
    });

    it("maps emoticons to emoji and prefers the emoji fallback Confluence gives", () => {
        expect(md('<p><ac:emoticon ac:name="tick"/> <ac:emoticon ac:name="blue-star" ac:emoji-fallback="🔵"/></p>')).toBe("✅ 🔵");
    });

    it("renders the fallback of newer Cloud nodes", () => {
        expect(md('<ac:adf-extension><ac:adf-node type="x"/><ac:adf-fallback><p>запасний текст</p></ac:adf-fallback></ac:adf-extension>')).toBe(
            "запасний текст",
        );
    });

    it("refuses storage that is not well-formed", () => {
        expect(() => md("<p>не закрито")).toThrow(StorageParseError);
    });
});

describe("tables and tasks", () => {
    it("renders a table with the first row as the header and escapes pipes", () => {
        const html = "<table><tbody><tr><th>Назва</th><th>Значення</th></tr><tr><td>a | b</td><td><p>1</p></td></tr></tbody></table>";
        const result = convert(html);
        expect(result.markdown).toBe("| Назва | Значення |\n| --- | --- |\n| a \\| b | 1 |");
        expect(result.warnings).toEqual([]);
    });

    it("keeps merged cells in an HTML table, and warns when a cell loses the shape of a list", async () => {
        const html =
            '<table><tr><td rowspan="2">Група</td><td>1</td></tr><tr><td>2</td></tr><tr><td colspan="2"><ul><li>x</li><li>y</li></ul></td></tr></table>';
        const result = convert(html);
        expect(result.markdown).toBe(
            '<table>\n<tr><td rowspan="2">Група</td><td>1</td></tr>\n<tr><td>2</td></tr>\n<tr><td colspan="2">- x<br>- y</td></tr>\n</table>',
        );
        expect(result.warnings).toEqual([{ code: "table-flattened" }]);
        expect(await normalizeMarkdown(result.markdown)).toBe(result.markdown);
    });

    it("keeps the fill of cells; grey header cells are the look of Confluence, not a fill", async () => {
        const result = convert(
            '<table><tr><th class="highlight-grey" data-highlight-colour="grey">А</th><th data-highlight-colour="blue">Б</th></tr>' +
                '<tr><td data-highlight-colour="grey">1</td><td style="background-color: rgb(255,255,0);">2</td></tr></table>',
        );
        expect(result).toEqual({
            markdown:
                '<table>\n<tr><th>А</th><th style="background-color: blue">Б</th></tr>\n<tr><td style="background-color: gray">1</td><td style="background-color: yellow">2</td></tr>\n</table>',
            warnings: [],
        });
        expect(await normalizeMarkdown(result.markdown)).toBe(result.markdown);
    });

    it("keeps lines, markup, links and code of the cells in an HTML table, and pads a short row", async () => {
        const result = convert(
            '<table><tr><th colspan="2">Крок</th></tr>' +
                '<tr><td><p>Перший &amp; <strong>другий</strong></p><p>a*b &lt;tag&gt;<br/><a href="https://example.test/?a=1&amp;b=2">лінк</a></p></td><td><span style="color: rgb(255,0,0);">червоне</span> <code>x|y</code></td></tr>' +
                "<tr><td><pre>if (a &lt; b)\n  c();</pre></td></tr></table>",
        );
        expect(result.markdown).toBe(
            [
                "<table>",
                '<tr><th colspan="2">Крок</th></tr>',
                '<tr><td>Перший & <strong>другий</strong><br>a*b &lt;tag><br><a href="https://example.test/?a=1&amp;b=2">лінк</a></td><td><span style="color: red">червоне</span> <code>x|y</code></td></tr>',
                "<tr><td><code>if (a &lt; b)</code><br><code>c();</code></td><td></td></tr>",
                "</table>",
            ].join("\n"),
        );
        expect(await normalizeMarkdown(result.markdown)).toBe(result.markdown);
    });

    it("reads the cells of an HTML table as the source has them: styles inside words, addresses, quotes", () => {
        const cell = (inner: string): string => /<td>(.*)<\/td><td colspan/.exec(convert(`<table><tr><td>${inner}</td><td colspan="2">x</td></tr></table>`).markdown)![1];
        expect(cell("<p><strong>Увага:</strong>текст, сло<em>во</em>м, <s>ні</s>так</p>")).toBe("<strong>Увага:</strong>текст, сло<em>во</em>м, <s>ні</s>так");
        expect(cell('<p>сло<strong><span style="color: rgb(255,0,0)">во</span></strong></p>')).toBe('сло<span style="color: red"><strong>во</strong></span>');
        expect(cell("<p><strong>раз<br/>два</strong></p>")).toBe("<strong>раз</strong><br><strong>два</strong>");
        expect(cell("<p>https://host.test/foo_bar, first_last@corp.test, a*b ~~c</p>")).toBe("https://host.test/foo_bar, first_last@corp.test, a*b ~~c");
        expect(cell('<p><a href="https://host.test/foo_bar">https://host.test/foo_bar</a></p>')).toBe('<a href="https://host.test/foo_bar">https://host.test/foo_bar</a>');
        expect(cell(`<p>C:\\</p>${macro("info", body("<p>примітка</p>"))}<h3>Крок</h3>`)).toBe("C:\\<br>примітка<br><strong>Крок</strong>");
    });

    it("turns blocks nested in a cell into lines of text, with a warning", () => {
        const nested = '<table><tr><th colspan="2">а</th></tr><tr><td>б</td><td>в</td></tr></table>';
        const expandInCell = macro("expand", param("title", "Деталі") + body("<p>раз</p><p>два</p>"));
        const result = convert(`<table><tr><td data-highlight-colour="red">${nested}</td><td>${expandInCell}</td></tr></table>${nested}`);
        expect(result.markdown).toBe(
            '<table>\n<tr><td style="background-color: red">а |<br>б | в</td><td><strong>Деталі</strong><br>раз<br>два</td></tr>\n</table>\n\n' +
                '<table>\n<tr><th colspan="2">а</th></tr>\n<tr><td>б</td><td>в</td></tr>\n</table>',
        );
        expect(result.warnings).toContainEqual({ code: "table-flattened" });
    });

    it("puts an HTML table and a collapsible block of a list item after its text", async () => {
        const table = '<table><tr><td colspan="2">а</td></tr><tr><td>б</td><td>в</td></tr></table>';
        const html = '<table>\n<tr><td colspan="2">а</td></tr>\n<tr><td>б</td><td>в</td></tr>\n</table>';
        expect(await normalizeMarkdown(md(`<ul><li>пункт${table}</li></ul>`))).toBe(`* пункт\n\n${html}`);
        expect(md(`<ul><li>пункт${macro("expand", param("title", "Т") + body("<p>x</p>"))}</li></ul>`)).toMatch(/^- пункт\n\n {2}<details>\n/);
    });

    it("moves images out of an HTML table too, a link in their place", () => {
        const result = convert('<table><tr><td colspan="2">До <ac:image><ri:attachment ri:filename="plan.png"/></ac:image></td></tr><tr><td>1</td><td>2</td></tr></table>');
        expect(result.markdown).toContain('<a href="/api/attachments/att1">plan.png</a>');
        expect(result.markdown).toMatch(/<\/table>\n\n!\[plan\.png\]\(\/api\/attachments\/att1\)$/);
        expect(result.warnings).toEqual([{ code: "image-moved" }]);
    });

    it("flattens merged cells for a text shown without HTML, with a warning", () => {
        const result = convert('<table><tr><td rowspan="2">Група</td><td data-highlight-colour="red">1</td></tr><tr><td>2</td></tr></table>', { withoutHtml: true });
        expect(result).toEqual({ markdown: "| Група | 1 |\n| --- | --- |\n|  | 2 |", warnings: [{ code: "table-flattened" }] });
    });

    it("clips a row span at the end of the table", () => {
        expect(md('<table><tr><td rowspan="1000">a</td><td>b</td></tr></table>')).toBe("| a | b |\n| --- | --- |");
    });

    it("renders task lists as one checklist, nested tasks after their parent", () => {
        const task = (status: string, text: string, nested = ""): string =>
            `<ac:task><ac:task-id>1</ac:task-id><ac:task-status>${status}</ac:task-status><ac:task-body>${text}${nested}</ac:task-body></ac:task>`;
        const html = `<ac:task-list>${task("complete", "зроблено")}${task("incomplete", "<strong>ні</strong>", `<ac:task-list>${task("complete", "підзадача")}</ac:task-list>`)}</ac:task-list>`;
        expect(md(html)).toBe("- [x] зроблено\n- [ ] **ні**\n- [x] підзадача");
        expect(md(`<ac:task-list>${task("complete", "перша")}<ac:task-list>${task("incomplete", "поруч")}</ac:task-list>${task("complete", "остання")}</ac:task-list>`)).toBe(
            "- [x] перша\n- [ ] поруч\n- [x] остання",
        );
    });
});

describe("links, files and people", () => {
    it("links an imported page to its WikiRazom address", () => {
        const html = '<p><ac:link><ri:page ri:content-title="Довідник"/><ac:plain-text-link-body><![CDATA[див. <тут>]]></ac:plain-text-link-body></ac:link></p>';
        expect(convert(html)).toEqual({ markdown: "[див. \\<тут\\>](/p/page1)", warnings: [] });
    });

    it("links a page outside the import back to Confluence, with a warning", () => {
        const result = convert('<p><ac:link><ri:page ri:content-title="Інша сторінка" ri:space-key="HR"/></ac:link></p>');
        expect(result.markdown).toBe("[Інша сторінка](https://wiki.example.test/display/HR/%D0%86%D0%BD%D1%88%D0%B0%20%D1%81%D1%82%D0%BE%D1%80%D1%96%D0%BD%D0%BA%D0%B0)");
        expect(result.warnings).toEqual([{ code: "link-unresolved", detail: "Інша сторінка" }]);
    });

    it("keeps the rich link body and drops links to anchors on the same page", () => {
        const html =
            '<p><ac:link><ri:page ri:content-title="Довідник"/><ac:link-body><em>курсивне</em> посилання</ac:link-body></ac:link> і <ac:link ac:anchor="x"><ac:plain-text-link-body><![CDATA[якір]]></ac:plain-text-link-body></ac:link></p>';
        expect(md(html)).toBe("[*курсивне* посилання](/p/page1) і якір");
    });

    it("links files of this page and of other pages", () => {
        const html =
            '<p><ac:link><ri:attachment ri:filename="plan.png"/></ac:link> <ac:link><ri:attachment ri:filename="x.pdf"><ri:page ri:content-title="Довідник"/></ri:attachment></ac:link></p>';
        expect(md(html)).toBe("[plan.png](/api/attachments/att1) [x.pdf](/api/attachments/att2)");
    });

    it("keeps a link around an image without alt text as a separate link", () => {
        const result = convert('<p><a href="https://example.org"><img src="https://example.org/a.png"/></a></p>');
        expect(result.markdown).toBe("[https://example.org](https://example.org)\n\n![](https://example.org/a.png)");
    });

    it("renders images and reports the ones whose file is missing", () => {
        const html =
            '<p><ac:image ac:alt="схема"><ri:attachment ri:filename="plan.png"/></ac:image><ac:image><ri:attachment ri:filename="lost.png"/></ac:image><ac:image><ri:url ri:value="https://img.example.test/a b.png"/></ac:image></p>';
        const result = convert(html);
        expect(result.markdown).toBe("![схема](/api/attachments/att1)\n\n![](https://img.example.test/a%20b.png)");
        expect(result.warnings).toEqual([{ code: "attachment-missing", detail: "lost.png" }]);
    });

    it("lifts images out of text, emphasis, links, list items, headings, table cells and quotes, so the wiki keeps them", async () => {
        const image = '<ac:image><ri:attachment ri:filename="plan.png"/></ac:image>';
        const result = convert(
            `<p>Текст до ${image} і <strong>жирний ${image}</strong> далі</p>` +
                `<p><ac:link><ri:page ri:content-title="Довідник"/><ac:link-body>${image}</ac:link-body></ac:link></p>` +
                `<ul><li>Пункт ${image}</li><li>Другий</li></ul><h2>Схема ${image}</h2>` +
                `<table><tr><th>Назва</th><th>Фото</th></tr><tr><td>План</td><td>${image}</td></tr></table><blockquote><p>Цитата ${image}</p></blockquote>`,
        );
        const shown = "![plan.png](/api/attachments/att1)";
        expect(await normalizeMarkdown(result.markdown)).toBe(
            [
                "Текст до",
                shown,
                "і **жирний**",
                shown,
                "далі",
                "[plan.png](/p/page1)",
                shown,
                "* Пункт",
                shown,
                "* Другий",
                "### Схема",
                shown,
                "| Назва      | Фото                              |\n| ---------- | --------------------------------- |\n| План       | [plan.png](/api/attachments/att1) |",
                shown,
                "> Цитата",
                shown,
            ].join("\n\n"),
        );
        expect(result.warnings).toEqual([{ code: "image-moved" }, { code: "image-moved" }, { code: "image-moved" }]);
    });

    it("moves the images of a checklist after it, so the wiki keeps them", async () => {
        const image = '<ac:image><ri:attachment ri:filename="plan.png"/></ac:image>';
        const task = (text: string): string => `<ac:task><ac:task-status>incomplete</ac:task-status><ac:task-body>${text}</ac:task-body></ac:task>`;
        const result = convert(`<ac:task-list>${task(`Глянути ${image} завтра`)}${task("Закрити")}</ac:task-list>`);
        expect(await normalizeMarkdown(result.markdown)).toBe("* [ ] Глянути завтра\n* [ ] Закрити\n\n![plan.png](/api/attachments/att1)");
        expect(result.warnings).toEqual([{ code: "image-moved" }]);
    });

    describe("image size", () => {
        const sized = (attrs: string, extra?: Partial<StorageContext>): string => md(`<p><ac:image ${attrs}><ri:attachment ri:filename="plan.png"/></ac:image></p>`, extra);
        const tag = (width: number): string => `<img alt="plan.png" src="/api/attachments/att1" width="${width}">`;
        const imageSize = () => ({ width: 1600, height: 800 });

        it("keeps the width, and works it out from the file when Confluence holds only the height", () => {
            expect(sized('ac:width="300"')).toBe(tag(300));
            expect(sized('ac:width="300px" ac:height="999"', { imageSize })).toBe(tag(300));
            expect(sized('ac:height="250"', { imageSize })).toBe(tag(500));
        });

        it("leaves an image unsized when its width cannot be told", () => {
            const plain = "![plan.png](/api/attachments/att1)";
            expect(sized('ac:height="250"')).toBe(plain);
            expect(sized('ac:height="250"', { imageSize: () => undefined })).toBe(plain);
            expect(sized('ac:width="50%"')).toBe(plain);
            expect(sized('ac:thumbnail="true"', { imageSize })).toBe(plain);
        });

        it("names the attached images whose file has to be measured", () => {
            const image = (attrs: string, inner: string): string => `<ac:image ${attrs}>${inner}</ac:image>`;
            const file = (name: string, holder = ""): string => `<ri:attachment ri:filename="${name}">${holder}</ri:attachment>`;
            expect(
                imagesSizedByHeight(
                    `<table><tr><td>${image('ac:height="250"', file("a.png"))}</td></tr></table>` +
                        image('ac:height="250"', file("b.png", '<ri:page ri:content-title="Довідник"/>')) +
                        image('ac:height="250" ac:width="10"', file("c.png")) +
                        image("", file("d.png")) +
                        image('ac:height="250"', '<ri:url ri:value="https://img.example.test/e.png"/>'),
                ),
            ).toEqual([{ fileName: "a.png" }, { fileName: "b.png", page: { title: "Довідник" } }]);
        });

        it("lifts a sized image out of text, headings, links and table cells, a cell keeping a link to it", async () => {
            const image = '<ac:image ac:alt="схема *1*" ac:width="300"><ri:attachment ri:filename="plan.png"/></ac:image>';
            const shown = '<img alt="схема *1*" src="/api/attachments/att1" width="300">';
            const link = "[схема \\*1\\*](/api/attachments/att1)";
            expect(md(`<p>До <strong>жирний ${image}</strong> після</p>`)).toBe(`До **жирний**\n\n${shown}\n\nпісля`);
            expect(md(`<h2>Схема ${image}</h2>`)).toBe(`### Схема\n\n${shown}`);
            expect(md(`<p><a href="https://example.test/x">${image}</a></p>`)).toBe(`[схема \\*1\\*](https://example.test/x)\n\n${shown}`);
            const table = md(`<table><tr><th>Фото</th></tr><tr><td>${image}</td></tr></table>`);
            expect(table).toContain(link);
            expect(table.endsWith(`\n\n${shown}`)).toBe(true);
            expect(await normalizeMarkdown(shown)).toBe(shown);
        });

        it("leaves code samples of an image alone, inline and in a block", () => {
            for (const sample of ['<img alt="Logo" src="/logo.png">', '<img alt="Logo" src="/logo.png" width="9">', "![Logo](/logo.png)"]) {
                const escaped = sample.replace(/</g, "&lt;").replace(/>/g, "&gt;");
                expect(md(`<p>Тег <strong><code>${escaped}</code></strong> тут</p>`)).toBe(`Тег **\`${sample}\`** тут`);
                expect(md(`<h2><code>${escaped}</code></h2>`)).toBe(`### \`${sample}\``);
                expect(md(macro("code", `<ac:plain-text-body><![CDATA[${sample}]]></ac:plain-text-body>`), { withoutHtml: true })).toBe(`\`\`\`\n${sample}\n\`\`\``);
            }
        });

        it("writes images without a width for a text shown without HTML", () => {
            expect(sized('ac:width="300"', { withoutHtml: true })).toBe("![plan.png](/api/attachments/att1)");
        });

        it("lifts the image of a list inside a table cell as well", () => {
            const table = md('<table><tr><th>Кроки</th></tr><tr><td><ul><li>Крок <ac:image ac:width="300"><ri:attachment ri:filename="plan.png"/></ac:image></li></ul></td></tr></table>');
            expect(table).toContain("[plan.png](/api/attachments/att1)");
            expect(table.endsWith(`\n\n${tag(300)}`)).toBe(true);
            expect(table.match(/<img/g)).toHaveLength(1);
        });

        it("refuses a page with the character that marks images, which XML does not allow", () => {
            expect(() => md("<p>\u00010\u0001</p>")).toThrow("Некоректний формат сторінки");
            expect(() => md("<p>&#1;0&#1;</p>")).toThrow("Некоректний формат сторінки");
        });

        it("does not take the same text in a paragraph for an image", () => {
            expect(md('<p>&lt;img alt="" src="/x" width="1"&gt;</p>')).toBe('\\<img alt="" src="/x" width="1"\\>');
        });
    });

    it("writes a mention as the person's name, or reports an unknown person", () => {
        const result = convert('<p><ac:link><ri:user ri:userkey="u1"/></ac:link>, <ac:link><ri:user ri:username="ghost"/></ac:link></p>');
        expect(result.markdown).toBe("Олена Тест, ghost");
        const known = md('<p><ac:link><ri:user ri:userkey="u1"/></ac:link>, <ac:link><ri:user ri:username="ghost"/></ac:link></p>', { userId: (ref) => (ref.userKey === "u1" ? "w1" : undefined) });
        expect(known).toBe("[@Олена Тест](/u/w1), ghost");
        expect(result.warnings).toEqual([{ code: "user-unknown", detail: "ghost" }]);
    });

    it("keeps plain links and their text", () => {
        expect(md('<p><a href="https://example.test/a (1)">сайт</a> <a href="https://example.test/b"></a></p>')).toBe(
            "[сайт](https://example.test/a%20%281%29) [https://example.test/b](https://example.test/b)",
        );
    });
});

describe("macros", () => {
    it("turns info, tip, note, warning and panel into callouts", () => {
        const html = ["info", "tip", "note", "warning", "panel"].map((name) => macro(name, body(`<p>${name}</p>`))).join("");
        expect(md(html)).toBe(
            "> [!NOTE]\n> info\n\n> [!TIP]\n> tip\n\n> [!WARNING]\n> note\n\n> [!CAUTION]\n> warning\n\n> [!NOTE]\n> panel",
        );
    });

    it("puts a callout title on its first line in bold", () => {
        expect(md(macro("info", param("title", "Увага*") + body("<p>Рядок 1</p><p>Рядок 2</p>")))).toBe(
            "> [!NOTE]\n> **Увага\\***\n>\n> Рядок 1\n>\n> Рядок 2",
        );
    });

    it("turns code macros into fences that their content cannot close", () => {
        const code = (language: string, text: string): string =>
            macro("code", (language ? param("language", language) : "") + `<ac:plain-text-body><![CDATA[${text}]]></ac:plain-text-body>`);
        expect(md(code("SQL", "SELECT 1 WHERE a < b;"))).toBe("```sql\nSELECT 1 WHERE a < b;\n```");
        expect(md(code("none", "```\nx\n```"))).toBe("````\n```\nx\n```\n````");
        expect(md(macro("noformat", "<ac:plain-text-body><![CDATA[plain]]></ac:plain-text-body>"))).toBe("```\nplain\n```");
        const legacy = '<ac:macro ac:name="code"><ac:default-parameter>Java</ac:default-parameter><ac:plain-text-body><![CDATA[x]]></ac:plain-text-body></ac:macro>';
        expect(md(legacy)).toBe("```java\nx\n```");
    });

    it("turns an expand into a collapsible block, titled «Розгорнути» when it has no title", () => {
        expect(md(macro("expand", param("title", "Деталі &lt;A &amp; B&gt;") + body("<p>сховане</p><ul><li>пункт</li></ul>")))).toBe(
            "<details>\n<summary>Деталі &lt;A & B></summary>\n\nсховане\n\n- пункт\n\n</details>",
        );
        expect(md(macro("expand", body("<p>без заголовка</p>")))).toBe("<details>\n<summary>Розгорнути</summary>\n\nбез заголовка\n\n</details>");
        expect(md(macro("expand", param("title", "Порожня")))).toBe("");
    });

    it("keeps an expand a collapsible block through the wiki's normalization, nested ones included", async () => {
        const markdown = md(macro("expand", param("title", "Зовнішня") + body(`<p>текст</p>${macro("expand", param("title", "Внутрішня") + body("<h3>Крок</h3><p>глибше</p>"))}`)));

        expect(await normalizeMarkdown(markdown)).toBe(
            "<details>\n<summary>Зовнішня</summary>\n\nтекст\n\n<details>\n<summary>Внутрішня</summary>\n\n#### Крок\n\nглибше\n\n</details>\n\n</details>",
        );
    });

    it("keeps a status in the running text", () => {
        expect(md(`<p>Стан: ${macro("status", param("colour", "Green") + param("title", "Готово"))}.</p>`)).toBe('Стан: <span style="background-color: green">**Готово**</span>.');
        expect(md(macro("status", param("title", "Чернетка")))).toBe("**Чернетка**");
        expect(md(macro("status", param("colour", "Red") + param("title", "Стоп")), { withoutHtml: true })).toBe("**Стоп**");
    });

    it("keeps the content of layout macros and drops hidden excerpts", () => {
        const html = macro("section", body(macro("column", body("<p>колонка</p>")))) + macro("excerpt", param("hidden", "true") + body("<p>прихований</p>"));
        expect(md(html)).toBe("колонка");
    });

    it("turns include and file macros into links, and lists the page's attachments", () => {
        const html =
            macro("include", param("", '<ac:link><ri:page ri:content-title="Довідник"/></ac:link>')) +
            macro("view-file", param("name", '<ri:attachment ri:filename="plan.png"/>')) +
            macro("attachments");
        expect(md(html)).toBe("[Довідник](/p/page1)\n\n[plan.png](/api/attachments/att1)\n\n- [plan.png](/api/attachments/att1)");
    });

    it("turns a Google Drive file into one link to it, also inside a link, where Confluence puts the macro", () => {
        const url = "https://docs.google.com/spreadsheets/d/abc_DEF/edit?usp=sharing";
        const file = (value: string): string => `<ac:macro ac:name="lref-gdrive-file">${param("url", value)}</ac:macro>`;
        const link = `[https://docs.google.com/spreadsheets/d/abc\\_DEF/edit?usp=sharing](${url})`;
        expect(convert(`<p>Звіт: <a href="${url}">${file(url)}</a></p>`)).toEqual({ markdown: `Звіт: ${link}`, warnings: [] });
        expect(md(`<p>${file(`<ri:url ri:value="${url}"/>`)}</p>`)).toBe(link);
        expect(convert(macro("lref-gdrive-file")).warnings).toEqual([{ code: "macro-unsupported", detail: "lref-gdrive-file" }]);
    });

    it("drops navigation silently and view-time lists with a warning", () => {
        const result = convert(macro("toc") + macro("children") + macro("recently-updated") + "<p>текст</p>");
        expect(result).toEqual({ markdown: "текст", warnings: [{ code: "macro-dropped", detail: "recently-updated" }] });
    });

    it("leaves a visible note for an unknown macro and keeps its content", () => {
        const result = convert(macro("drawio", param("diagramName", "схема")) + macro("ui-tabs", body("<p>вміст вкладки</p>")));
        const note = (name: string): string => `> [!WARNING]\n> Макрос «${name}» не перенесено з Confluence. [Оригінал](${SOURCE_URL})`;
        expect(result.markdown).toBe(`${note("drawio")}\n\n${note("ui-tabs")}\n\nвміст вкладки`);
        expect(result.warnings).toEqual([
            { code: "macro-unsupported", detail: "drawio" },
            { code: "macro-unsupported", detail: "ui-tabs" },
        ]);
    });

    it("writes the note in the workspace language", () => {
        expect(md(macro("drawio"), { labels: IMPORT_LABELS.en })).toBe(
            `> [!WARNING]\n> The "drawio" macro was not imported from Confluence. [Original](${SOURCE_URL})`,
        );
    });

    it("keeps a single Jira issue key and treats an issue list as unknown", () => {
        const result = convert(`<p>${macro("jira", param("key", "ABC-12"))}</p>` + macro("jira", param("jqlQuery", "project = ABC")));
        expect(result.markdown.startsWith("ABC-12\n\n> [!WARNING]")).toBe(true);
        expect(result.warnings).toEqual([{ code: "macro-unsupported", detail: "jira" }]);
    });

    it("uses converters a team registers for its own macros", () => {
        const macros = defaultMacros().register("drawio", (call, render) => ({ block: `Діаграма: ${render.text(call.params.get("diagramName")?.children.join("") ?? "")}` }));
        expect(md(macro("DrawIO", param("diagramName", "схема_1")), { macros })).toBe("Діаграма: схема\\_1");
    });
});

describe("canonical form", () => {
    it("produces Markdown the editor keeps: normalizing it twice changes nothing more", async () => {
        const html =
            "<h1>Інструкція</h1><p>Вступ з <strong>жирним</strong>.</p>" +
            macro("info", param("title", "Важливо") + body("<p>Перший</p><p>Другий</p>")) +
            "<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>" +
            '<ac:task-list><ac:task><ac:task-status>complete</ac:task-status><ac:task-body>готово</ac:task-body></ac:task></ac:task-list>' +
            "<ul><li><p>пункт</p><p>з продовженням</p><ul><li>вкладений</li></ul></li></ul>" +
            macro("code", param("language", "js") + "<ac:plain-text-body><![CDATA[run();]]></ac:plain-text-body>");
        const once = await normalizeMarkdown(md(html));
        expect(await normalizeMarkdown(once)).toBe(once);
        expect(once).toContain("> [!NOTE]\n> **Важливо**");
        expect(once).toContain("* [x] готово");
        expect(once).toContain("* пункт з продовженням\n  * вкладений");
        expect(once).toContain("```js\nrun();\n```");
    }, 60_000);
});
