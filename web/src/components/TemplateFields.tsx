import { TextInput } from "@mantine/core";
import { useText } from "../settings/SettingsProvider";

const MAX_NAME = 200;
const MAX_DESCRIPTION = 500;

export interface TemplateText {
    name: string;
    description: string;
}

/** Name and description of a page template, for a new one and for a change. */
export function TemplateFields({ value, onChange }: { value: TemplateText; onChange: (value: TemplateText) => void }) {
    const ui = useText();
    return (
        <>
            <TextInput
                label={ui("Назва шаблону", "Template name")}
                value={value.name}
                onChange={(event) => onChange({ ...value, name: event.currentTarget.value })}
                maxLength={MAX_NAME}
                required
                data-autofocus
            />
            <TextInput
                label={ui("Опис", "Description")}
                placeholder={ui("Коли брати цей шаблон", "When to use this template")}
                value={value.description}
                onChange={(event) => onChange({ ...value, description: event.currentTarget.value })}
                maxLength={MAX_DESCRIPTION}
            />
        </>
    );
}
