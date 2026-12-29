// @vitest-environment jsdom
/** Merging cells in the editor: the texts of the cells become lines of one, whatever their styles. */
import { BlockNoteEditor } from "@blocknote/core";
import { CellSelection, mergeCells } from "prosemirror-tables";
import { afterEach, beforeEach, expect, it } from "vitest";
import { toMarkdown } from "../../web/src/editor/markdown.js";
import { singleParagraphCells } from "../../web/src/editor/mergedCells.js";

let editor: BlockNoteEditor;
let host: HTMLDivElement;

beforeEach(() => {
    host = document.createElement("div");
    document.body.appendChild(host);
    editor = BlockNoteEditor.create({ tables: { splitCells: true }, extensions: [singleParagraphCells] });
    editor.mount(host);
});

afterEach(() => {
    editor.unmount();
    host.remove();
});

/** Merges the first column of the table, as the button over the selected cells does. */
function mergeFirstColumn(markdown: string): string {
    editor.replaceBlocks(editor.document, editor.tryParseMarkdownToBlocks(markdown));
    const cells: number[] = [];
    editor.prosemirrorState.doc.descendants((node, pos) => {
        if (node.type.name === "tableRow") cells.push(pos + 1);
    });
    const view = editor.prosemirrorView!;
    view.dispatch(view.state.tr.setSelection(CellSelection.create(view.state.doc, cells[1], cells.at(-1)!) as never));
    mergeCells(view.state, view.dispatch);
    return toMarkdown(editor, editor.document).trim();
}

it("keeps the texts of merged cells on lines of their own, whatever their styles", () => {
    expect(mergeFirstColumn("| А | Б |\n| --- | --- |\n| **Готово** | 1 |\n| Далі | 2 |\n| [лінк](/p/1) | 3 |")).toBe(
        '<table>\n<tr><th>А</th><th>Б</th></tr>\n<tr><td rowspan="3"><strong>Готово</strong><br>Далі<br><a href="/p/1">лінк</a></td><td>1</td></tr>\n<tr><td>2</td></tr>\n<tr><td>3</td></tr>\n</table>',
    );
    expect(editor.prosemirrorState.doc.textContent).toContain("Готово");
});

it("adds no lines for empty cells", () => {
    expect(mergeFirstColumn("| А | Б |\n| --- | --- |\n| x | 1 |\n|  | 2 |")).toContain('<td rowspan="2">x</td>');
});
