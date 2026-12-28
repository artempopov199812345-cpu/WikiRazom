import { useEffect, useState, type FormEvent } from "react";
import { Button, Group, Modal, PasswordInput, Stack } from "@mantine/core";
import { api } from "../api";
import { notifyError, notifySuccess } from "../notify";
import { useText } from "../settings/SettingsProvider";

const EMPTY = { current: "", next: "", repeat: "" };

/** The signed-in person's own password. The server checks the current one and the workspace's password rules. */
export function ChangePasswordModal({ opened, onClose }: { opened: boolean; onClose: () => void }) {
    const ui = useText();
    const [values, setValues] = useState(EMPTY);
    const [busy, setBusy] = useState(false);

    // Passwords do not stay in memory once the dialog is closed.
    useEffect(() => {
        if (!opened) setValues(EMPTY);
    }, [opened]);

    const mismatch = values.repeat !== "" && values.repeat !== values.next;
    const complete = values.current !== "" && values.next !== "" && values.repeat === values.next;

    const submit = async (event: FormEvent) => {
        event.preventDefault();
        if (!complete || busy) return;
        setBusy(true);
        try {
            await api.changePassword(values.current, values.next);
            notifySuccess(ui("На інших пристроях потрібно увійти з новим паролем", "Other devices have to sign in with the new password"), ui("Пароль змінено", "Password changed"));
            onClose();
        } catch (error) {
            notifyError(error, ui("Не вдалося змінити пароль", "Could not change the password"));
        } finally {
            setBusy(false);
        }
    };

    const field = (key: keyof typeof EMPTY, label: string, autoComplete: string) => ({
        label,
        autoComplete,
        value: values[key],
        onChange: (event: { currentTarget: { value: string } }) => {
            const { value } = event.currentTarget;
            setValues((all) => ({ ...all, [key]: value }));
        },
        required: true,
        visibilityToggleButtonProps: { "aria-label": ui("Показати або приховати пароль", "Show or hide password") },
    });

    return (
        <Modal opened={opened} onClose={onClose} title={ui("Змінити пароль", "Change password")} centered size="sm">
            <form onSubmit={(event) => void submit(event)}>
                <Stack gap="md">
                    <PasswordInput {...field("current", ui("Поточний пароль", "Current password"), "current-password")} data-autofocus />
                    <PasswordInput {...field("next", ui("Новий пароль", "New password"), "new-password")} />
                    <PasswordInput
                        {...field("repeat", ui("Новий пароль ще раз", "New password again"), "new-password")}
                        error={mismatch && ui("Паролі не збігаються", "The passwords do not match")}
                    />
                    <Group justify="flex-end" gap="xs">
                        <Button variant="default" onClick={onClose} disabled={busy}>
                            {ui("Скасувати", "Cancel")}
                        </Button>
                        <Button type="submit" loading={busy} disabled={!complete}>
                            {ui("Змінити", "Change")}
                        </Button>
                    </Group>
                </Stack>
            </form>
        </Modal>
    );
}
