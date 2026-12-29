import { useState, type FormEvent } from "react";
import { ActionIcon, Badge, Button, Group, Modal, Stack } from "@mantine/core";
import { IconPencil, IconTemplate, IconTrash } from "@tabler/icons-react";
import { api, type SpaceDto, type TemplateDto } from "../../api";
import { formatDate } from "../../format";
import { useAsync } from "../../hooks";
import { notifyError, notifySuccess } from "../../notify";
import { useText } from "../../settings/SettingsProvider";
import { ActorName } from "../Badges";
import { ConfirmModal, EmptyState, ErrorAlert, LoadingLines } from "../Common";
import { TemplateFields } from "../TemplateFields";

interface TemplatesModalProps {
    opened: boolean;
    onClose: () => void;
    space: SpaceDto;
}

/** The page templates offered in a space: its own and those of the whole wiki. The viewer changes the ones they manage. */
export function TemplatesModal({ opened, onClose, space }: TemplatesModalProps) {
    const ui = useText();
    const templates = useAsync(opened ? () => api.listTemplates(space.id) : null, [opened, space.id]);
    const [editing, setEditing] = useState<TemplateDto | null>(null);
    const [removing, setRemoving] = useState<TemplateDto | null>(null);
    const [busy, setBusy] = useState(false);

    const close = () => {
        setEditing(null);
        onClose();
    };

    const run = async (action: () => Promise<unknown>, done: string, failed: string) => {
        setBusy(true);
        try {
            await action();
            notifySuccess(done);
            setEditing(null);
            setRemoving(null);
        } catch (error) {
            notifyError(error, failed);
        } finally {
            setBusy(false);
            templates.reload();
        }
    };

    return (
        <>
            <Modal opened={opened && !removing} onClose={close} title={ui("Шаблони сторінок", "Page templates")} centered size="lg">
                {templates.data === undefined ? (
                    templates.error === undefined ? (
                        <LoadingLines rows={4} />
                    ) : (
                        <ErrorAlert error={templates.error} title={ui("Не вдалося завантажити шаблони", "Could not load the templates")} />
                    )
                ) : templates.data.length === 0 ? (
                    <EmptyState
                        icon={<IconTemplate size={24} stroke={1.7} />}
                        title={ui("Шаблонів ще немає", "No templates yet")}
                        description={ui("Відкрийте сторінку-зразок і виберіть у її меню «Зберегти як шаблон».", "Open a sample page and choose “Save as template” in its menu.")}
                    />
                ) : (
                    templates.data.map((template) =>
                        editing?.id === template.id ? (
                            <TemplateForm
                                key={template.id}
                                template={template}
                                busy={busy}
                                onCancel={() => setEditing(null)}
                                onSave={(text) => void run(() => api.updateTemplate(template.id, text), ui("Шаблон змінено", "Template changed"), ui("Не вдалося змінити шаблон", "Could not change the template"))}
                            />
                        ) : (
                            <div key={template.id} className="list-row">
                                <div className="list-row-body">
                                    <div className="list-row-title">
                                        {template.name}{" "}
                                        {template.spaceId === null && (
                                            <Badge size="sm" variant="light">
                                                {ui("Уся вікі", "Whole wiki")}
                                            </Badge>
                                        )}
                                    </div>
                                    {template.description && <div>{template.description}</div>}
                                    <div className="list-row-meta">
                                        <time dateTime={template.updatedAt}>{formatDate(template.updatedAt)}</time>
                                        <span className="meta-dot">
                                            <ActorName actor={template.updatedBy} size="xs" />
                                        </span>
                                    </div>
                                </div>
                                {template.canManage && (
                                    <div className="list-row-end">
                                        <ActionIcon variant="subtle" color="gray" disabled={busy} aria-label={ui(`Змінити назву й опис шаблону «${template.name}»`, `Edit the name and description of “${template.name}”`)} onClick={() => setEditing(template)}>
                                            <IconPencil size={16} />
                                        </ActionIcon>
                                        <ActionIcon variant="subtle" color="red" disabled={busy} aria-label={ui(`Видалити шаблон «${template.name}»`, `Delete the template “${template.name}”`)} onClick={() => setRemoving(template)}>
                                            <IconTrash size={16} />
                                        </ActionIcon>
                                    </div>
                                )}
                            </div>
                        ),
                    )
                )}
            </Modal>
            <ConfirmModal
                opened={opened && removing !== null}
                title={ui("Видалити шаблон?", "Delete the template?")}
                message={ui(`Шаблон «${removing?.name ?? ""}» зникне назавжди. Сторінки, створені з нього, залишаться.`, `The template “${removing?.name ?? ""}” will be gone for good. Pages made from it stay.`)}
                confirmLabel={ui("Видалити", "Delete")}
                loading={busy}
                onConfirm={() => removing && void run(() => api.deleteTemplate(removing.id), ui("Шаблон видалено", "Template deleted"), ui("Не вдалося видалити шаблон", "Could not delete the template"))}
                onClose={() => setRemoving(null)}
            />
        </>
    );
}

function TemplateForm({ template, busy, onCancel, onSave }: { template: TemplateDto; busy: boolean; onCancel: () => void; onSave: (text: { name: string; description: string }) => void }) {
    const ui = useText();
    const [text, setText] = useState({ name: template.name, description: template.description });
    const submit = (event: FormEvent) => {
        event.preventDefault();
        if (text.name.trim()) onSave(text);
    };
    return (
        <form className="list-row" onSubmit={submit}>
            <Stack gap="sm" className="list-row-body">
                <TemplateFields value={text} onChange={setText} />
                <Group justify="flex-end" gap="xs">
                    <Button size="xs" variant="default" onClick={onCancel} disabled={busy}>
                        {ui("Скасувати", "Cancel")}
                    </Button>
                    <Button size="xs" type="submit" loading={busy} disabled={!text.name.trim()}>
                        {ui("Зберегти", "Save")}
                    </Button>
                </Group>
            </Stack>
        </form>
    );
}
