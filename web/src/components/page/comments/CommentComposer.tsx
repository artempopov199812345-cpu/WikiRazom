import type { Dispatch, RefObject, SetStateAction } from "react";
import { ActionIcon, Button } from "@mantine/core";
import { IconX } from "@tabler/icons-react";
import { writeMentions } from "../../../mentions";
import { notifyError } from "../../../notify";
import { useText } from "../../../settings/SettingsProvider";
import { appendDictation, dictationReady, useVoiceStatus, VoiceButton } from "../../../voice";
import { QUOTE_MAX, type PickedQuote } from "../commentAnchor";
import { finishSending, startSending, typeText, type CommentDraft } from "./commentDraft";
import { MentionTextarea } from "./MentionTextarea";

const MAX_LENGTH = 5000;
const CUT_TITLE = `Цитату скорочено до ${QUOTE_MAX} символів`;

interface CommentComposerProps {
    /** The unsent comment. The page screen owns it, so it survives the composer unmounting (see commentDraft.ts). */
    draft: CommentDraft;
    onDraftChange: Dispatch<SetStateAction<CommentDraft>>;
    /** Sends the trimmed text, its mentions as they are stored. The text is cleared when the promise resolves, unless the reader typed more meanwhile. */
    onSubmit: (text: string) => Promise<void>;
    /** Focus target for the comments icon in the top bar (the rail composer). */
    inputRef?: RefObject<HTMLTextAreaElement | null>;
    /** The quote the comment will be attached to, set by a selection in the article. */
    anchor?: PickedQuote | null;
    onRemoveAnchor?: () => void;
    /** Present for a reply or an edit inside a card: the actions then always show, with a way out. */
    inline?: { label: string; submitLabel: string; onCancel: () => void };
}

/**
 * Composer at the top of the comments panel: grows with the text, Ctrl+Enter sends, the send button appears once there is
 * text. A quote from a selection shows above the field, and its × detaches the comment from the text. A quote that was cut
 * to QUOTE_MAX characters ends with an ellipsis; the server keeps the cut text.
 */
export function CommentComposer({ draft, onDraftChange, onSubmit, inputRef, anchor, onRemoveAnchor, inline }: CommentComposerProps) {
    const ui = useText();
    const voice = useVoiceStatus();
    const micReady = dictationReady(voice);
    const text = draft.text.trim();
    const busy = draft.sending;
    // The server counts the stored form, where a mention is longer than its name.
    const stored = writeMentions(draft).trim();
    const length = Array.from(stored).length;
    const tooLong = length > MAX_LENGTH;

    const send = async () => {
        if (!text || busy || tooLong) return;
        onDraftChange((current) => startSending(current));
        let ok = false;
        try {
            await onSubmit(stored);
            ok = true;
        } catch (error) {
            notifyError(error, inline ? ui("Не вдалося зберегти коментар", "Could not save the comment") : "Не вдалося додати коментар");
        } finally {
            onDraftChange((current) => finishSending(current, text, ok));
        }
    };

    return (
        <div className="comment-composer">
            {anchor && (
                <div className="comment-composer-quote" title={anchor.truncated ? CUT_TITLE : undefined}>
                    <p className="comment-composer-quote-text">{`«${anchor.anchor.quote}${anchor.truncated ? "…" : ""}»`}</p>
                    {onRemoveAnchor && (
                        <ActionIcon variant="subtle" color="gray" size="sm" aria-label="Прибрати цитату" onClick={onRemoveAnchor}>
                            <IconX size={14} stroke={1.8} aria-hidden />
                        </ActionIcon>
                    )}
                </div>
            )}
            <MentionTextarea
                inputRef={inputRef}
                placeholder={inline?.label ?? "Напишіть коментар…"}
                aria-label={inline?.label ?? "Текст коментаря"}
                autoFocus={inline !== undefined}
                value={draft}
                onChange={(value, picked) => onDraftChange((current) => typeText(current, value, picked))}
                onKeyDown={(event) => {
                    if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                        event.preventDefault();
                        void send();
                    }
                }}
                autosize
                minRows={1}
                maxRows={8}
                maxLength={MAX_LENGTH}
                error={tooLong && ui(`Задовго: ${length} з ${MAX_LENGTH} символів разом зі згадками`, `Too long: ${length} of ${MAX_LENGTH} characters with the mentions`)}
                size="sm"
                rightSection={
                    micReady ? (
                        <VoiceButton
                            size={24}
                            className="comment-voice"
                            onText={(spoken) =>
                                onDraftChange((current) => ({ ...current, text: appendDictation(current.text, spoken, MAX_LENGTH) }))
                            }
                        />
                    ) : undefined
                }
                rightSectionWidth={micReady ? 34 : undefined}
                rightSectionPointerEvents="all"
                rightSectionProps={{ className: "comment-voice-section" }}
            />
            {(text || inline) && (
                <div className="comment-composer-actions">
                    <span className="comment-composer-hint">Ctrl + Enter</span>
                    {inline && (
                        <Button size="xs" variant="subtle" color="gray" onClick={inline.onCancel} disabled={busy}>
                            {ui("Скасувати", "Cancel")}
                        </Button>
                    )}
                    <Button size="xs" variant="light" onClick={() => void send()} loading={busy} disabled={!text || tooLong}>
                        {inline?.submitLabel ?? "Надіслати"}
                    </Button>
                </div>
            )}
        </div>
    );
}
