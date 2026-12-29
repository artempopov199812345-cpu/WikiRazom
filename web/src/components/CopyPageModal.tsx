import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { Alert, Button, Checkbox, Group, Modal, Select, Stack, Text, TextInput } from "@mantine/core";
import { api, type PageDto } from "../api";
import { useAsync } from "../hooks";
import { atLeast } from "../levels";
import { notifyError, notifySuccess } from "../notify";
import { useText } from "../settings/SettingsProvider";
import { ErrorAlert } from "./Common";
import { useSpaceContext } from "./SpaceContext";
import { branchOf, parentOptions, ROOT, rootOption } from "./tree/parentOptions";

const MAX_TITLE = 300;

interface CopyPageModalProps {
    opened: boolean;
    onClose: () => void;
    page: PageDto;
}

/** Copies a page, with its subpages if asked, to a place the reader may edit, and opens the copy. */
export function CopyPageModal({ opened, onClose, page }: CopyPageModalProps) {
    const ui = useText();
    const navigate = useNavigate();
    const { bumpTree } = useSpaceContext();
    const [title, setTitle] = useState("");
    const [spaceId, setSpaceId] = useState(page.spaceId);
    const [chosen, setChosen] = useState<string | null>(null);
    const [withSubpages, setWithSubpages] = useState(false);
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        if (!opened) return;
        const suffix = ui(" (копія)", " (copy)");
        setTitle(page.title.slice(0, MAX_TITLE - suffix.length) + suffix);
        setSpaceId(page.spaceId);
        setChosen(page.parentId ?? ROOT);
        setWithSubpages(false);
    }, [opened, page.id]);

    const spaces = useAsync(opened ? () => api.listSpaces() : null, [opened]);
    const source = useAsync(opened ? () => api.getTree(page.spaceId) : null, [opened, page.spaceId]);
    const target = useAsync(opened ? async () => ({ spaceId, nodes: await api.getTree(spaceId) }) : null, [opened, spaceId]);

    const subpages = useMemo(() => branchOf(source.data ?? [], page.id).size - 1, [source.data, page.id]);
    const places = useMemo(() => {
        // The tree of the space chosen before stays until the new one arrives.
        if (target.data?.spaceId !== spaceId || !spaces.data) return undefined;
        const space = spaces.data.find((item) => item.id === spaceId);
        return [...(space && atLeast(space.level, "edit") ? [rootOption()] : []), ...parentOptions(target.data.nodes, (node) => atLeast(node.level, "edit"))];
    }, [target.data, spaces.data, spaceId]);
    const place = places?.find((item) => item.value === chosen)?.value ?? places?.[0]?.value ?? null;
    const error = spaces.error ?? target.error;

    const submit = async (event: FormEvent) => {
        event.preventDefault();
        if (!title.trim() || !place || busy) return;
        setBusy(true);
        try {
            const copy = await api.copyPage(page.id, { spaceId, parentId: place === ROOT ? null : place, title: title.trim(), withSubpages });
            bumpTree();
            notifySuccess(ui("Сторінку скопійовано", "Page copied"));
            onClose();
            navigate(`/p/${copy.id}`);
        } catch (failure) {
            notifyError(failure, ui("Не вдалося скопіювати сторінку", "Could not copy the page"));
        } finally {
            setBusy(false);
        }
    };

    return (
        <Modal opened={opened} onClose={onClose} title={ui("Копіювати сторінку", "Copy page")} centered>
            <form onSubmit={(event) => void submit(event)}>
                <Stack gap="md">
                    <TextInput label={ui("Назва копії", "Title of the copy")} value={title} onChange={(event) => setTitle(event.currentTarget.value)} maxLength={MAX_TITLE} required data-autofocus />
                    {error !== undefined && <ErrorAlert error={error} title={ui("Не вдалося завантажити простори й сторінки", "Could not load the spaces and pages")} />}
                    <Select
                        label={ui("Простір", "Space")}
                        data={(spaces.data ?? []).map((space) => ({ value: space.id, label: space.name }))}
                        value={spaceId}
                        onChange={(value) => value && setSpaceId(value)}
                        searchable
                        allowDeselect={false}
                    />
                    {places?.length === 0 ? (
                        <Alert color="yellow">{ui("У цьому просторі ви не можете створювати сторінки. Виберіть інший.", "You cannot create pages in this space. Choose another one.")}</Alert>
                    ) : (
                        <Select
                            label={ui("Батьківська сторінка", "Parent page")}
                            data={places ?? []}
                            value={place}
                            onChange={(value) => value && setChosen(value)}
                            disabled={!places}
                            searchable
                            allowDeselect={false}
                        />
                    )}
                    {subpages > 0 && (
                        <Checkbox
                            label={ui(`Разом із підсторінками (${subpages})`, `Include subpages (${subpages})`)}
                            checked={withSubpages}
                            onChange={(event) => setWithSubpages(event.currentTarget.checked)}
                        />
                    )}
                    <Text size="sm" c="dimmed">
                        {ui(
                            "Копіюються текст і вкладення. Історія, коментарі та дозволи не переносяться: доступ до копії визначає нове місце. Для кого сторінку закрито, для того закрита й копія.",
                            "The text and attachments are copied. History, comments and permissions are not: the new place decides who has access. Whoever is denied the page is denied its copy.",
                        )}
                    </Text>
                    <Group justify="flex-end">
                        <Button variant="default" onClick={onClose} disabled={busy}>
                            {ui("Скасувати", "Cancel")}
                        </Button>
                        <Button type="submit" loading={busy} disabled={!title.trim() || !place}>
                            {ui("Копіювати", "Copy")}
                        </Button>
                    </Group>
                </Stack>
            </form>
        </Modal>
    );
}
