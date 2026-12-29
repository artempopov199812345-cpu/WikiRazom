import { useEffect, useLayoutEffect, useRef, useState, type Ref } from "react";
import { Combobox, Textarea, useCombobox, type TextareaProps } from "@mantine/core";
import { useMergedRef } from "@mantine/hooks";
import { loadPeople, matchPeople, mentionQuery, type MentionText, type Person } from "../../../mentions";

interface MentionTextareaProps extends Omit<TextareaProps, "value" | "onChange" | "ref"> {
    value: MentionText;
    /** The text and its people after typing; `picked` is the person just chosen from the list. */
    onChange: (text: string, picked?: Person) => void;
    inputRef?: Ref<HTMLTextAreaElement>;
}

/** A text field that offers people after "@". While the list is open, Enter and the arrows belong to it. */
export function MentionTextarea({ value, onChange, inputRef, onKeyDown, onBlur, ...props }: MentionTextareaProps) {
    const field = useRef<HTMLTextAreaElement>(null);
    const ref = useMergedRef(field, inputRef);
    const [people, setPeople] = useState<readonly Person[]>([]);
    const [typed, setTyped] = useState<ReturnType<typeof mentionQuery>>(null);
    /** Where the caret goes once the chosen name is in the field. */
    const caret = useRef<number | null>(null);
    const choices = typed ? matchPeople(people, typed.query) : [];
    const opened = choices.length > 0;
    const combobox = useCombobox({ opened, onOpenedChange: (open) => !open && setTyped(null) });
    const asking = typed !== null;

    useEffect(() => {
        if (!asking) return;
        let live = true;
        // Without the list the name stays plain text.
        loadPeople().then((list) => live && setPeople(list), () => {});
        return () => {
            live = false;
        };
    }, [asking]);

    const { selectFirstOption } = combobox;
    const shown = choices.map(({ id }) => id).join();
    useEffect(() => {
        if (shown) selectFirstOption();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [shown]);

    useLayoutEffect(() => {
        if (caret.current === null) return;
        field.current?.setSelectionRange(caret.current, caret.current);
        caret.current = null;
    }, [value.text]);

    const pick = (id: string) => {
        const person = choices.find((choice) => choice.id === id);
        if (!person || !typed) return;
        const before = `${value.text.slice(0, typed.start)}@${person.name} `;
        caret.current = before.length;
        setTyped(null);
        onChange(before + value.text.slice(typed.start + 1 + typed.query.length).replace(/^ /, ""), person);
    };

    return (
        <Combobox store={combobox} onOptionSubmit={pick} position="bottom-start" shadow="md">
            <Combobox.Target withKeyboardNavigation={opened}>
                <Textarea
                    {...props}
                    ref={ref}
                    value={value.text}
                    onChange={(event) => {
                        const { value: text, selectionStart } = event.currentTarget;
                        setTyped(mentionQuery(text, selectionStart));
                        onChange(text);
                    }}
                    onKeyDown={(event) => {
                        if (!opened) onKeyDown?.(event);
                    }}
                    onBlur={(event) => {
                        setTyped(null);
                        onBlur?.(event);
                    }}
                />
            </Combobox.Target>
            <Combobox.Dropdown>
                <Combobox.Options>
                    {choices.map((person) => (
                        <Combobox.Option key={person.id} value={person.id}>
                            {person.name}
                        </Combobox.Option>
                    ))}
                </Combobox.Options>
            </Combobox.Dropdown>
        </Combobox>
    );
}
