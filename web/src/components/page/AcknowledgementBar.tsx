import { useEffect, useId, useState } from "react";
import { Badge, Button, Group, Modal, MultiSelect, Skeleton, Stack, Table, Text, TextInput } from "@mantine/core";
import { IconBellRinging, IconCircleCheck, IconDownload, IconListCheck, IconSettings } from "@tabler/icons-react";
import { api, type AcknowledgementDto, type AcknowledgementMarkDto, type AcknowledgementPersonDto, type AudienceRefDto } from "../../api";
import { formatDate, formatDateTime } from "../../format";
import { useAsync } from "../../hooks";
import { notifyError, notifySuccess, notifyWarning } from "../../notify";
import { useText } from "../../settings/SettingsProvider";
import { buildCsv, csvFileName, downloadCsv, localDayStamp } from "../table/csv";

/** The page actions menu asks the bar of this page to open its settings (detail: the page id). */
export const ACKNOWLEDGEMENT_SETUP_EVENT = "wrz:acknowledgement-setup";
/** The longest text the server keeps (ACK_STATEMENT_CHARS in server/src/page-acknowledgements.ts). */
const STATEMENT_MAX = 300;

export function openAcknowledgementSetup(pageId: string): void {
    window.dispatchEvent(new CustomEvent(ACKNOWLEDGEMENT_SETUP_EVENT, { detail: { pageId } }));
}

/**
 * Acknowledgement under an article: the reader confirms once with "Ознайомлений", at the version on screen, and sees when
 * they did. The people who look after the page also see how many of those asked have acknowledged, the report with its
 * CSV, the settings and a reminder to those who have not. Nothing is shown while the state cannot be loaded or the page does not ask, unless the settings
 * are open. The state is asked for again when `loaded`, the page as it was loaded last, changes.
 */
export function AcknowledgementBar({ pageId, version, loaded }: { pageId: string; version: number; loaded?: unknown }) {
    const ui = useText();
    const state = useAsync(() => api.pageAcknowledgement(pageId), [pageId, loaded]);
    const [busy, setBusy] = useState(false);
    const [dialog, setDialog] = useState<"report" | "setup" | null>(null);
    const titleId = useId();

    useEffect(() => {
        const open = (event: Event) => {
            if ((event as CustomEvent<{ pageId: string }>).detail?.pageId === pageId) setDialog("setup");
        };
        window.addEventListener(ACKNOWLEDGEMENT_SETUP_EVENT, open);
        return () => window.removeEventListener(ACKNOWLEDGEMENT_SETUP_EVENT, open);
    }, [pageId]);

    const ack = state.data;
    const setup = dialog === "setup" && <AcknowledgementSetup pageId={pageId} current={ack} onClose={() => setDialog(null)} onSaved={state.setData} />;
    if (state.error || (ack && !ack.enabled)) return setup || null;
    if (!ack) return <Skeleton h={36} radius="md" />;

    const confirm = async () => {
        setBusy(true);
        try {
            state.setData(await api.acknowledge(pageId, version));
        } catch (error) {
            notifyError(error, ui("Не вдалося підтвердити ознайомлення", "Could not confirm"));
        } finally {
            setBusy(false);
        }
    };

    const remind = async () => {
        setBusy(true);
        try {
            const reminded = await api.remindToAcknowledge(pageId);
            if (reminded > 0) notifySuccess(ui(`Нагадування отримали: ${reminded}`, `Reminded: ${reminded}`), ui("Нагадано", "Reminder sent"));
            else notifyWarning(ui("Усіх, хто ще не ознайомився, вже питали протягом останньої години.", "Everyone who has not acknowledged was asked within the last hour."), ui("Нагадувати ще рано", "Too early to remind"));
        } catch (error) {
            notifyError(error, ui("Не вдалося нагадати", "Could not send the reminder"));
        } finally {
            setBusy(false);
        }
    };

    const report = ack.report;
    const acknowledged = (people: AcknowledgementPersonDto[]) => people.filter((p) => p.marks.length > 0).length;
    const asked = report?.people.filter((p) => p.asked) ?? [];
    return (
        <section className="ack-bar" aria-labelledby={titleId}>
            <div className="feedback-head">
                <p id={titleId} className="feedback-question">
                    {ack.statement || ui("Ознайомлення з документом", "Acknowledge this document")}
                </p>
                {report && (
                    <span className="feedback-totals" title={ui("Видно редакторам", "Shown to editors")}>
                        {report.audience.length
                            ? ui(`Ознайомились ${acknowledged(asked)} з ${asked.length}`, `${acknowledged(asked)} of ${asked.length} acknowledged`)
                            : ui(`Ознайомились ${acknowledged(report.people)}`, `${acknowledged(report.people)} acknowledged`)}
                    </span>
                )}
            </div>
            <div className="feedback-actions">
                {ack.mine ? (
                    <Badge color="green" variant="light" size="lg" leftSection={<IconCircleCheck size={16} stroke={1.8} />}>
                        {ui(`Ви ознайомились ${formatDate(ack.mine.at)}`, `You acknowledged on ${formatDate(ack.mine.at)}`)}
                    </Badge>
                ) : (
                    <Button color="brand" size="sm" leftSection={<IconCircleCheck size={16} stroke={1.8} />} loading={busy} onClick={() => void confirm()}>
                        {ui("Ознайомлений", "I have read it")}
                    </Button>
                )}
                {report && (
                    <>
                        {acknowledged(asked) < asked.length && (
                            <Button variant="subtle" color="gray" size="xs" leftSection={<IconBellRinging size={15} />} disabled={busy} onClick={() => void remind()}>
                                {ui("Нагадати", "Remind")}
                            </Button>
                        )}
                        <Button variant="subtle" color="gray" size="xs" leftSection={<IconListCheck size={15} />} onClick={() => setDialog("report")}>
                            {ui("Звіт", "Report")}
                        </Button>
                        <Button variant="subtle" color="gray" size="xs" leftSection={<IconSettings size={15} />} onClick={() => setDialog("setup")}>
                            {ui("Налаштувати", "Settings")}
                        </Button>
                    </>
                )}
            </div>
            {dialog === "report" && report && <AcknowledgementReport people={report.people} onClose={() => setDialog(null)} />}
            {setup}
        </section>
    );
}

/** How a mark reads in the report and its CSV: the version read here, or the text it was given under elsewhere. */
function useMarkText() {
    const ui = useText();
    return (mark: AcknowledgementMarkDto): string =>
        mark.imported ? ui(`Перенесено: ${mark.statement}`, `Carried over: ${mark.statement}`) : ui(`Версія ${mark.pageVersion}`, `Version ${mark.pageVersion}`);
}

function AcknowledgementReport({ people, onClose }: { people: AcknowledgementPersonDto[]; onClose: () => void }) {
    const ui = useText();
    const markText = useMarkText();
    const exportCsv = () => {
        const listed = (p: AcknowledgementPersonDto) => (p.asked ? ui("Так", "Yes") : ui("Ні", "No"));
        const rows = people.flatMap((p) => (p.marks.length ? p.marks.map((m) => [p.name, listed(p), formatDateTime(m.at), markText(m)]) : [[p.name, listed(p), ui("Ще ні", "Not yet"), ""]]));
        downloadCsv(csvFileName("acknowledgements", localDayStamp(), false), buildCsv([ui("Людина", "Person"), ui("Просили", "Asked"), ui("Коли", "When"), ui("Що", "What")], rows));
    };
    return (
        <Modal opened onClose={onClose} title={ui("Хто ознайомився", "Who has acknowledged")} size="lg">
            <Stack gap="md">
                <Table striped>
                    <Table.Thead>
                        <Table.Tr>
                            <Table.Th>{ui("Людина", "Person")}</Table.Th>
                            <Table.Th>{ui("Коли", "When")}</Table.Th>
                            <Table.Th>{ui("Що", "What")}</Table.Th>
                        </Table.Tr>
                    </Table.Thead>
                    <Table.Tbody>
                        {people.map((p) => (
                            <Table.Tr key={p.userId}>
                                <Table.Td>
                                    {p.name}
                                    {!p.asked && (
                                        <Text span size="sm" c="dimmed">
                                            {ui(" · не просили", " · not asked")}
                                        </Text>
                                    )}
                                </Table.Td>
                                <Table.Td>{p.marks[0] ? formatDateTime(p.marks[0].at) : <Text size="sm" c="dimmed">{ui("Ще ні", "Not yet")}</Text>}</Table.Td>
                                <Table.Td>{p.marks.map((m, i) => <div key={i}>{markText(m)}</div>)}</Table.Td>
                            </Table.Tr>
                        ))}
                    </Table.Tbody>
                </Table>
                <Group justify="flex-end">
                    <Button variant="default" leftSection={<IconDownload size={16} />} onClick={exportCsv}>
                        {ui("Завантажити CSV", "Download CSV")}
                    </Button>
                </Group>
            </Stack>
        </Modal>
    );
}

const refOf = (value: string): AudienceRefDto => {
    const [type, ...id] = value.split(":");
    return { type: type as AudienceRefDto["type"], id: id.join(":") };
};

/** Turns acknowledgement on, changes its text and whom it asks, or turns it off (the marks given stay). */
function AcknowledgementSetup({ pageId, current, onClose, onSaved }: { pageId: string; current: AcknowledgementDto | undefined; onClose: () => void; onSaved: (next: AcknowledgementDto) => void }) {
    const ui = useText();
    const directory = useAsync(() => api.directory(), []);
    const [statement, setStatement] = useState(current?.enabled ? current.statement : "");
    const [audience, setAudience] = useState<string[]>(current?.report?.audience.map((a) => `${a.type}:${a.id}`) ?? []);
    const [busy, setBusy] = useState(false);

    const options = directory.data
        ? [
              { group: ui("Групи", "Groups"), items: directory.data.groups.map((g) => ({ value: `group:${g.id}`, label: g.name })) },
              { group: ui("Люди", "People"), items: directory.data.users.map((u) => ({ value: `user:${u.id}`, label: u.name })) },
          ].filter((section) => section.items.length > 0)
        : [];

    const run = async (action: () => Promise<AcknowledgementDto>, failure: string) => {
        setBusy(true);
        try {
            onSaved(await action());
            onClose();
        } catch (error) {
            notifyError(error, failure);
        } finally {
            setBusy(false);
        }
    };
    const save = () => run(() => api.setAcknowledgement(pageId, { statement, audience: audience.map(refOf) }), ui("Не вдалося зберегти ознайомлення", "Could not save"));
    const turnOff = () =>
        run(async () => {
            await api.removeAcknowledgement(pageId);
            return api.pageAcknowledgement(pageId);
        }, ui("Не вдалося вимкнути ознайомлення", "Could not turn it off"));

    return (
        <Modal opened onClose={onClose} title={ui("Ознайомлення з документом", "Acknowledgement")}>
            <Stack gap="md">
                <TextInput
                    label={ui("Текст біля кнопки", "Text next to the button")}
                    placeholder={ui("Ознайомлення з документом", "Acknowledge this document")}
                    value={statement}
                    maxLength={STATEMENT_MAX}
                    onChange={(event) => setStatement(event.currentTarget.value)}
                />
                <MultiSelect
                    label={ui("Кого просити", "Who is asked")}
                    description={ui("Без адресатів ознайомитися може кожен читач, але звіт не покаже, хто ще ні", "With nobody listed any reader may acknowledge, but the report cannot show who has not")}
                    placeholder={directory.loading ? ui("Завантаження…", "Loading…") : ui("Люди й групи", "People and groups")}
                    data={options}
                    value={audience}
                    onChange={setAudience}
                    searchable
                    clearable
                    nothingFoundMessage={ui("Нікого не знайдено", "Nobody found")}
                />
                <Group justify="space-between">
                    {current?.enabled ? (
                        <Button variant="subtle" color="red" disabled={busy} onClick={() => void turnOff()}>
                            {ui("Вимкнути", "Turn off")}
                        </Button>
                    ) : (
                        <span />
                    )}
                    <Button loading={busy} onClick={() => void save()}>
                        {current?.enabled ? ui("Зберегти", "Save") : ui("Увімкнути", "Turn on")}
                    </Button>
                </Group>
            </Stack>
        </Modal>
    );
}
