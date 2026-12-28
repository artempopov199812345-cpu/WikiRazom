/*
 * Colour of the selected text and of its background: the editor's palette in two rows of swatches. The names come from
 * the editor's own dictionary, and each swatch shows the shade the current theme gives the colour.
 */
import { useState } from "react";
import { COLORS_DARK_MODE_DEFAULT, COLORS_DEFAULT, type BlockNoteEditor } from "@blocknote/core";
import { ActionIcon, Popover, SimpleGrid, Stack, Text, Tooltip, useComputedColorScheme } from "@mantine/core";
import { IconPalette } from "@tabler/icons-react";
import { PALETTE } from "../../../server/src/content/colors.js";

const LABEL = "Колір тексту і фону";
const DEFAULT = "default";

export type ColorStyle = "textColor" | "backgroundColor";

export interface ColorMenuProps {
    editor: BlockNoteEditor<any, any, any>;
    /** Colours at the cursor or of the selection; "default" for none. */
    active: Record<ColorStyle, string>;
}

export function ColorMenu({ editor, active }: ColorMenuProps) {
    const [opened, setOpened] = useState(false);
    const shades = useComputedColorScheme("light") === "dark" ? COLORS_DARK_MODE_DEFAULT : COLORS_DEFAULT;
    const { colors: names, text_title, background_title } = editor.dictionary.color_picker;
    const colored = active.textColor !== DEFAULT || active.backgroundColor !== DEFAULT;

    const apply = (style: ColorStyle, color: string) => {
        if (color === DEFAULT) editor.removeStyles({ [style]: active[style] });
        else editor.addStyles({ [style]: color });
        setOpened(false);
        editor.focus();
    };

    const swatches = (style: ColorStyle, title: string) => (
        <Stack gap={4} role="group" aria-label={title}>
            <Text size="xs" c="var(--app-text-muted)">
                {title}
            </Text>
            <SimpleGrid cols={5} spacing={4} verticalSpacing={4}>
                {[DEFAULT, ...PALETTE].map((color) => (
                    <Tooltip key={color} label={names[color as keyof typeof names]}>
                        <ActionIcon
                            variant={active[style] === color ? "outline" : "subtle"}
                            color="gray"
                            size={30}
                            aria-label={names[color as keyof typeof names]}
                            aria-pressed={active[style] === color}
                            style={style === "textColor" ? { color: shades[color]?.text ?? "var(--app-text)" } : { background: shades[color]?.background, color: "var(--app-text)" }}
                            onMouseDown={(event) => event.preventDefault()}
                            onClick={() => apply(style, color)}
                        >
                            <Text span fw={600} size="sm" aria-hidden>
                                A
                            </Text>
                        </ActionIcon>
                    </Tooltip>
                ))}
            </SimpleGrid>
        </Stack>
    );

    return (
        <Popover opened={opened} onChange={setOpened} position="bottom-start" withArrow shadow="md" trapFocus>
            <Popover.Target>
                <Tooltip label={LABEL}>
                    <ActionIcon
                        variant={colored ? "light" : "subtle"}
                        color={colored ? "brand" : "gray"}
                        size={30}
                        aria-label={LABEL}
                        aria-pressed={colored}
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => setOpened(!opened)}
                    >
                        <IconPalette size={16} stroke={1.8} />
                    </ActionIcon>
                </Tooltip>
            </Popover.Target>
            <Popover.Dropdown>
                <Stack gap={10}>
                    {swatches("textColor", text_title)}
                    {swatches("backgroundColor", background_title)}
                </Stack>
            </Popover.Dropdown>
        </Popover>
    );
}
