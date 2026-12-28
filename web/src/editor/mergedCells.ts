/*
 * One paragraph in each table cell. Merging cells keeps the paragraphs of each, and BlockNote reads such a cell without a
 * break between two whose text differs in style, so the words would run together on save. Here a cell's paragraphs become
 * the lines of one.
 */
import { createExtension } from "@blocknote/core";
import { type EditorState, Plugin } from "prosemirror-state";

const CELL_ROLES: ReadonlySet<unknown> = new Set(["cell", "header_cell"]);

export const singleParagraphCells = createExtension({
    key: "wikirazom-single-paragraph-cells",
    prosemirrorPlugins: [
        new Plugin({
            appendTransaction(transactions, _before, state) {
                if (!transactions.some((transaction) => transaction.docChanged)) return null;
                const cells: { cell: EditorState["doc"]; pos: number }[] = [];
                state.doc.descendants((node, pos) => {
                    if (node.isTextblock) return false;
                    if (CELL_ROLES.has(node.type.spec.tableRole) && node.childCount > 1) cells.push({ cell: node, pos });
                    return true;
                });
                if (cells.length === 0) return null;
                const { tr } = state;
                // From the last cell, so the positions of those before it stay as they are.
                for (const { cell, pos } of cells.reverse()) {
                    const lines = cell.children.flatMap((paragraph, index) => [...(index === 0 ? [] : [state.schema.nodes.hardBreak.create()]), ...paragraph.children]);
                    tr.replaceWith(pos + 1, pos + 1 + cell.content.size, cell.child(0).type.create(cell.child(0).attrs, lines));
                }
                return tr;
            },
        }),
    ],
});
