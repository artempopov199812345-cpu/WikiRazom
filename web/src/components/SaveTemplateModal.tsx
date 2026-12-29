import { useEffect, useState, type FormEvent } from "react";
import { Button, Group, Modal, Select, Stack, Text } from "@mantine/core";
import { api, type PageDto } from "../api";
import { useAsync } from "../hooks";
import { notifyError, notifySuccess } from "../notify";
import { useText } from "../settings/SettingsProvider";
import { useMe } from "./AuthContext";
import { ErrorAlert } from "./Common";
import { TemplateFields } from "./TemplateFields";

const NEW_IN_SPACE = "__space__";
const NEW_IN_WIKI = "__wiki__";

interface SaveTemplateModalProps {
    opened: boolean;
    onClose: () => void;
    page: PageDto;
}

/** Saves the text and files of a page as a new template, or in place of those of a template the viewer manages. */
export function SaveTemplateModal({ opened, onClose, page }: SaveTemplateModalProps) {
    const ui = useText();
    const me = useMe();
    const templates = useAsync(opened ? () => api.listTemplates(page.spaceId) : null, [opened, page.spaceId]);
    const [target, setTarget] = useState(NEW_IN_SPACE);
    const [text, setText] = useState({ name: "", description: "" });
    const [busy, setBusy] = useState(false);

    useEffect(() => {
        if (!opened) return;
        setTarget(NEW_IN_SPACE);
        setText({ name: page.title.slice(0, 200), description: "" });
    }, [opened, page.id]);

    const manageable = (templates.data ?? []).filter((template) => template.canManage);
    const choose = (value: string) => {
        setTarget(value);
        const template = manageable.find((item) => item.id === value);
        if (template) setText({ name: template.name, description: template.description });
    };

    const submit = async (event: FormEvent) => {
        event.preventDefault();
        if (!text.name.trim() || busy) return;
        setBusy(true);
        try {
            if (target === NEW_IN_SPACE || target === NEW_IN_WIKI) await api.createTemplate({ ...text, pageId: page.id, spaceId: target === NEW_IN_SPACE ? page.spaceId : null });
            else await api.updateTemplate(target, { ...text, pageId: page.id });
            notifySuccess(ui("Шаблон збережено", "Template saved"));
            onClose();
        } catch (error) {
            notifyError(error, ui("Не вдалося зберегти шаблон", "Could not save the template"));
        } finally {
            setBusy(false);
        }
    };

    return (
        <Modal opened={opened} onClose={onClose} title={ui("Зберегти як шаблон", "Save as template")} centered>
            <form onSubmit={(event) => void submit(event)}>
                <Stack gap="md">
                    {templates.error !== undefined && <ErrorAlert error={templates.error} title={ui("Не вдалося завантажити шаблони", "Could not load the templates")} />}
                    <Select
                        label={ui("Куди зберегти", "Save to")}
                        data={[
                            { value: NEW_IN_SPACE, label: ui("Новий шаблон цього простору", "New template of this space") },
                            ...(me.isAdmin ? [{ value: NEW_IN_WIKI, label: ui("Новий шаблон для всієї вікі", "New template for the whole wiki") }] : []),
                            ...manageable.map((template) => ({ value: template.id, label: ui(`Замінити «${template.name}»`, `Replace “${template.name}”`) })),
                        ]}
                        value={target}
                        onChange={(value) => value && choose(value)}
                        allowDeselect={false}
                    />
                    <TemplateFields value={text} onChange={setText} />
                    <Text size="sm" c="dimmed">
                        {target === NEW_IN_WIKI || manageable.some((template) => template.id === target && template.spaceId === null)
                            ? ui("Текст і зображення побачать усі користувачі вікі.", "Every user of the wiki will see the text and images.")
                            : ui("Текст і зображення побачать усі, хто може читати цей простір.", "Everyone who can read the space will see the text and images.")}
                    </Text>
                    <Group justify="flex-end">
                        <Button variant="default" onClick={onClose} disabled={busy}>
                            {ui("Скасувати", "Cancel")}
                        </Button>
                        <Button type="submit" loading={busy} disabled={!text.name.trim()}>
                            {ui("Зберегти", "Save")}
                        </Button>
                    </Group>
                </Stack>
            </form>
        </Modal>
    );
}
