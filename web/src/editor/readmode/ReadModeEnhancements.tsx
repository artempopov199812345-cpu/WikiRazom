import { Fragment, useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { notifyError, notifySuccess } from "../../notify";
import { markLinks, unmarkLinks } from "./links";
import { LinkPreviewHost } from "../../components/page/LinkPreviewHost";
import { clearChecklistNames, nameChecklistBoxes } from "./checklistNames";
import { GoogleLinkCards } from "./googleLinks";
import { useInternalLinks } from "./useInternalLinks";
import { SortButton, TableToolbar } from "./TableControls";
import { downloadCsv } from "../../components/table/csv";
import { copyText, exportFileName, toCsv, toTsv } from "./tableExport";
import { applyRowOrder, cellText, clearStickyHeader, sameEntries, scanTables, syncSortHeaders, tableMatrix, type SortState, type TableEntry } from "./tables";
import { ReadTableModal, type ReadTableSource } from "../../components/table/ReadTableModal";
import { TABLE_EXPAND_MIN_ROWS } from "../../components/table/readTableModel";

export interface ReadModeEnhancementsProps {
    /** The editor root. Read when the effects run, because BlockNote renders its document after the first paint. */
    rootRef: RefObject<HTMLDivElement | null>;
    /** Read mode only. In edit mode nothing is attached and nothing is drawn. */
    enabled: boolean;
    pageTitle?: string;
}

/**
 * Read-mode extras of a page: hover previews of links to other pages, app links that stay in the same tab, the marks of
 * external links, and the tools of every table (sort, copy as TSV, CSV, and expand to a searchable view for longer tables).
 * None of it changes the document. The tables and links are found again after every change of the rendered page, and
 * everything is removed when read mode ends or the page unmounts.
 */
export function ReadModeEnhancements({ rootRef, enabled, pageTitle }: ReadModeEnhancementsProps) {
    const [tables, setTables] = useState<TableEntry[]>([]);
    const [sorts, setSorts] = useState<ReadonlyMap<HTMLTableElement, SortState>>(() => new Map());
    const [expanded, setExpanded] = useState<{ source: ReadTableSource; number: number; exportName: string } | null>(null);
    // Read by the scan, which runs outside React's render, so it always sees the latest sorts.
    const sortsRef = useRef<ReadonlyMap<HTMLTableElement, SortState>>(new Map());
    const entriesRef = useRef<TableEntry[]>([]);

    useInternalLinks(rootRef, enabled);

    /** Puts every table in the order of its sort and syncs the header attributes. Idempotent: it touches nothing that is already right. */
    const applyAll = useCallback(() => {
        for (const entry of entriesRef.current) {
            const sort = sortsRef.current.get(entry.table) ?? null;
            applyRowOrder(entry, sort);
            syncSortHeaders(entry, sort);
        }
    }, []);

    useEffect(() => {
        const root = rootRef.current;
        if (!enabled || !root) return;

        let frame = 0;
        const scan = () => {
            frame = 0;
            markLinks(root);
            nameChecklistBoxes(root);
            const next = scanTables(root);
            const changed = !sameEntries(entriesRef.current, next);
            entriesRef.current = next;
            applyAll();
            if (changed) setTables(next);
        };
        const schedule = () => {
            if (!frame) frame = requestAnimationFrame(scan);
        };

        const observer = new MutationObserver(schedule);
        observer.observe(root, { childList: true, subtree: true });
        scan();

        return () => {
            observer.disconnect();
            if (frame) cancelAnimationFrame(frame);
            clearChecklistNames(root);
            // Back to the original order, and the controls removed, so a page left in read mode keeps nothing of it.
            sortsRef.current = new Map();
            for (const entry of entriesRef.current) {
                applyRowOrder(entry, null);
                entry.toolbarHost.remove();
                clearStickyHeader(entry);
                for (const host of entry.sortHosts) host.remove();
                for (const cell of entry.sortCells) {
                    cell.removeAttribute("aria-sort");
                    cell.removeAttribute("data-readmode-sort");
                }
            }
            entriesRef.current = [];
            unmarkLinks(root);
            setTables([]);
            setSorts(new Map());
        };
    }, [rootRef, enabled, applyAll]);

    // A change of sort: the rows take the new order at once.
    useEffect(() => {
        sortsRef.current = sorts;
        applyAll();
    }, [sorts, applyAll]);

    const cycleSort = (table: HTMLTableElement, column: number) => {
        setSorts((previous) => {
            const next = new Map(previous);
            const current = previous.get(table);
            if (!current || current.column !== column) next.set(table, { column, direction: "asc" });
            else if (current.direction === "asc") next.set(table, { column, direction: "desc" });
            else next.delete(table);
            return next;
        });
    };

    const copyTable = async (table: HTMLTableElement) => {
        try {
            await copyText(toTsv(table));
            notifySuccess("Вставте таблицю в Excel або Google Таблиці", "Таблицю скопійовано");
        } catch (error) {
            notifyError(error, "Не вдалося скопіювати таблицю");
        }
    };

    if (!enabled) return null;

    return (
        <>
            <LinkPreviewHost rootRef={rootRef} enabled={enabled} />
            <GoogleLinkCards rootRef={rootRef} enabled={enabled} />
            {tables.map((entry, index) => {
                const number = index + 1;
                const sort = sorts.get(entry.table) ?? null;
                return (
                    <Fragment key={entry.id}>
                        {createPortal(
                            <TableToolbar
                                onCopy={() => void copyTable(entry.table)}
                                onDownload={() => {
                                    try {
                                        downloadCsv(exportFileName(pageTitle, number), toCsv(entry.table));
                                    } catch (error) {
                                        notifyError(error, "Не вдалося завантажити таблицю");
                                    }
                                }}
                                onExpand={
                                    entry.rowCount - entry.headerCount >= TABLE_EXPAND_MIN_ROWS
                                        ? () =>
                                              setExpanded({
                                                  source: { matrix: tableMatrix(entry.table, { repeatMerged: true }), headerCount: entry.headerCount },
                                                  number,
                                                  exportName: exportFileName(pageTitle, number).replace(/\.csv$/, ""),
                                              })
                                        : undefined
                                }
                            />,
                            entry.toolbarHost,
                        )}
                        {entry.sortCells.map((cell, column) => {
                            const direction = sort && sort.column === cell.cellIndex ? sort.direction : null;
                            return createPortal(
                                <SortButton name={cellText(cell)} direction={direction} onClick={() => cycleSort(entry.table, cell.cellIndex)} />,
                                entry.sortHosts[column],
                                `sort-${column}`,
                            );
                        })}
                    </Fragment>
                );
            })}
            <ReadTableModal
                source={expanded?.source ?? null}
                title={expanded ? `Таблиця ${expanded.number}` : ""}
                exportName={expanded?.exportName ?? ""}
                onClose={() => setExpanded(null)}
            />
        </>
    );
}
