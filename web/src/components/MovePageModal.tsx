import { useEffect, useMemo, useState } from "react";
import { Button, Group, Modal, Select, Stack } from "@mantine/core";
import { api, type PageDto } from "../api";
import { useAsync } from "../hooks";
import { notifyError, notifySuccess } from "../notify";
import { LoadingLines, ErrorAlert } from "./Common";
import { branchOf, parentOptions, ROOT, rootOption } from "./tree/parentOptions";

interface MovePageModalProps {
    opened: boolean;
    onClose: () => void;
    page: PageDto;
    onMoved: (page: PageDto) => void;
}

/** Picks a new parent page (or the space root). The page itself and its subtree are excluded. */
export function MovePageModal({ opened, onClose, page, onMoved }: MovePageModalProps) {
    const tree = useAsync(opened ? () => api.getTree(page.spaceId) : null, [opened, page.spaceId]);
    const [target, setTarget] = useState<string>(page.parentId ?? ROOT);
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        if (opened) setTarget(page.parentId ?? ROOT);
    }, [opened, page.parentId]);

    const options = useMemo(() => {
        const nodes = tree.data ?? [];
        // Under itself or a page below it, the page would make a loop.
        const branch = branchOf(nodes, page.id);
        return [rootOption(), ...parentOptions(nodes, (node) => !branch.has(node.id))];
    }, [tree.data, page.id]);

    const submit = async () => {
        const parentId = target === ROOT ? null : target;
        if (parentId === page.parentId) {
            onClose();
            return;
        }
        setBusy(true);
        try {
            const updated = await api.movePage(page.id, parentId);
            notifySuccess("Сторінку переміщено");
            onMoved(updated);
            onClose();
        } catch (error) {
            notifyError(error, "Не вдалося перемістити сторінку");
        } finally {
            setBusy(false);
        }
    };

    return (
        <Modal opened={opened} onClose={onClose} title="Перемістити сторінку" centered>
            <Stack gap="md">
                {tree.error !== undefined && tree.data === undefined ? (
                    <ErrorAlert error={tree.error} title="Не вдалося завантажити дерево" />
                ) : tree.loading && tree.data === undefined ? (
                    <LoadingLines rows={2} />
                ) : (
                    <Select
                        label="Нове батьківське розташування"
                        description="Сторінка перенесеться разом зі своїми підсторінками"
                        data={options}
                        value={target}
                        onChange={(value) => value && setTarget(value)}
                        searchable
                        allowDeselect={false}
                        nothingFoundMessage="Нічого не знайдено"
                    />
                )}
                <Group justify="flex-end">
                    <Button variant="default" onClick={onClose} disabled={busy}>
                        Скасувати
                    </Button>
                    <Button onClick={() => void submit()} loading={busy} disabled={tree.data === undefined}>
                        Перемістити
                    </Button>
                </Group>
            </Stack>
        </Modal>
    );
}
