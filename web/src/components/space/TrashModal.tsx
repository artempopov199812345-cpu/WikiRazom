import { useState } from "react";
import { Button, Modal, Text } from "@mantine/core";
import { IconArrowBackUp, IconTrash } from "@tabler/icons-react";
import { api, type SpaceDto, type TrashItemDto } from "../../api";
import { formatDate, formatDateTime, pluralUk } from "../../format";
import { useAsync } from "../../hooks";
import { notifyError, notifySuccess } from "../../notify";
import { useText } from "../../settings/SettingsProvider";
import { ActorName } from "../Badges";
import { EmptyState, ErrorAlert, LoadingLines } from "../Common";
import { PageEmoji } from "../page/PageEmoji";

interface TrashModalProps {
    opened: boolean;
    onClose: () => void;
    space: SpaceDto;
    onRestored: () => void;
}

/** The trash of a space: every deletion the viewer could undo, each restored with the subpages that went with it. */
export function TrashModal({ opened, onClose, space, onRestored }: TrashModalProps) {
    const ui = useText();
    const trash = useAsync(opened ? () => api.listTrash(space.id) : null, [opened, space.id]);
    const [busyId, setBusyId] = useState<string | null>(null);

    const restore = async (item: TrashItemDto) => {
        setBusyId(item.id);
        try {
            await api.undeletePage(item.id);
            notifySuccess(ui(`«${item.title}» знову на своєму місці`, `“${item.title}” is back in its place`), ui("Відновлено", "Restored"));
            onRestored();
        } catch (error) {
            notifyError(error, ui("Не вдалося відновити сторінку", "Could not restore the page"));
        } finally {
            setBusyId(null);
            // Subpages deleted earlier may be waiting for this page; after a refusal the list has changed as well.
            trash.reload();
        }
    };

    return (
        <Modal opened={opened} onClose={onClose} title={ui("Кошик простору", "Space trash")} centered size="lg">
            {trash.data === undefined ? (
                trash.error === undefined ? (
                    <LoadingLines rows={4} />
                ) : (
                    <ErrorAlert error={trash.error} title={ui("Не вдалося завантажити кошик", "Could not load the trash")} />
                )
            ) : trash.data.length === 0 ? (
                <EmptyState
                    icon={<IconTrash size={24} stroke={1.7} />}
                    title={ui("Кошик порожній", "The trash is empty")}
                    description={ui("Видалені сторінки з'являться тут.", "Deleted pages will appear here.")}
                />
            ) : (
                trash.data.map((item) => <TrashRow key={item.id} item={item} busy={busyId === item.id} disabled={busyId !== null} onRestore={() => void restore(item)} />)
            )}
        </Modal>
    );
}

function TrashRow({ item, busy, disabled, onRestore }: { item: TrashItemDto; busy: boolean; disabled: boolean; onRestore: () => void }) {
    const ui = useText();
    const subpages = item.pages - 1;
    return (
        <div className="list-row">
            <div className="list-row-body">
                <div className="list-row-title">
                    {item.icon && <PageEmoji icon={item.icon} />} {item.title || ui("Без назви", "Untitled")}
                </div>
                <div className="list-row-meta">
                    <time dateTime={item.deletedAt}>{formatDateTime(item.deletedAt)}</time>
                    {item.deletedBy && (
                        <span className="meta-dot">
                            <ActorName actor={item.deletedBy} size="xs" />
                        </span>
                    )}
                    {subpages > 0 && (
                        <span className="meta-dot">
                            {ui(`разом із ${subpages} ${pluralUk(subpages, "підсторінкою", "підсторінками", "підсторінками")}`, `with ${subpages} ${subpages === 1 ? "subpage" : "subpages"}`)}
                        </span>
                    )}
                    {item.purgeAt && (
                        <span className="meta-dot">
                            {ui("зникне назавжди", "gone for good")} {formatDate(item.purgeAt)}
                        </span>
                    )}
                </div>
            </div>
            <div className="list-row-end">
                {item.parentDeleted ? (
                    <Text size="xs" c="var(--app-text-muted)">
                        {ui("Спершу відновіть батьківську сторінку", "Restore the parent page first")}
                    </Text>
                ) : (
                    <Button size="sm" variant="light" leftSection={<IconArrowBackUp size={16} />} loading={busy} disabled={disabled} onClick={onRestore}>
                        {ui("Відновити", "Restore")}
                    </Button>
                )}
            </div>
        </div>
    );
}
