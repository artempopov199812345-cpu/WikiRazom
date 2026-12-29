import { memo, type ReactNode, type SetStateAction } from "react";
import { Button, Tooltip } from "@mantine/core";
import { IconArrowBackUp, IconCircleCheck, IconCursorText, IconPencil, IconRotate, IconTrash } from "@tabler/icons-react";
import type { CommentDto } from "../../../api";
import { formatDateTime, formatRelative } from "../../../format";
import { readMentions, splitMentions } from "../../../mentions";
import { useText } from "../../../settings/SettingsProvider";
import { ActorName } from "../../Badges";
import { ActorAvatar } from "../../ActorAvatar";
import { CommentComposer } from "./CommentComposer";
import { EMPTY_COMMENT_DRAFT, nextCardDraft, type CardDraft } from "./commentDraft";

/** What the viewer may do with a comment. */
export interface CommentRights {
    /** Edit-level users resolve any thread; others only their own. */
    resolve: boolean;
    reply: boolean;
    edit: boolean;
    remove: boolean;
}

/** The changes a card asks for. A change that fails rejects, and the card keeps the text. */
export interface CommentActions {
    onToggleResolved: (comment: CommentDto) => void;
    onReply: (comment: CommentDto, body: string) => Promise<void>;
    onEdit: (comment: CommentDto, body: string) => Promise<void>;
    onRemove: (comment: CommentDto) => void;
    /** Changes what is being written in the card; undefined closes it. */
    onWrite: (comment: CommentDto, update: (current: CardDraft | undefined) => CardDraft | undefined) => void;
}

interface CommentCardProps extends CommentRights {
    comment: CommentDto;
    actions: CommentActions;
    /** The reply or edit being written in the card. */
    writing?: CardDraft;
    /** The quote is no longer in the article: the card says so and the show action is off. */
    anchorMissing?: boolean;
    /** Scrolls the article to the quote and marks it. Absent when the article is not on screen. */
    onShowAnchor?: (comment: CommentDto) => void;
}

/**
 * One comment as a compact card. A comment with an inline anchor shows its quote first, with a way to find it in the text.
 * The actions show on hover and keyboard focus, and always on touch screens; a reply or an edit is written in the card.
 * Memoised: while a reader types in the composer the panel renders again, and the cards keep their DOM when their own props
 * have not changed.
 */
export const CommentCard = memo(function CommentCard({
    comment,
    actions,
    writing,
    resolve,
    reply,
    edit,
    remove,
    anchorMissing = false,
    onShowAnchor,
}: CommentCardProps) {
    const ui = useText();
    const write = (what: CardDraft["what"]) =>
        actions.onWrite(comment, () => ({ what, draft: what === "edit" ? { ...EMPTY_COMMENT_DRAFT, ...readMentions(comment.body) } : EMPTY_COMMENT_DRAFT }));
    const changeDraft = (update: SetStateAction<CardDraft["draft"]>) =>
        actions.onWrite(comment, (current) => current && nextCardDraft(current, typeof update === "function" ? update(current.draft) : update));
    const composer = (label: string, submitLabel: string, send: (body: string) => Promise<void>): ReactNode => (
        <CommentComposer
            draft={writing!.draft}
            onDraftChange={changeDraft}
            onSubmit={send}
            inline={{ label, submitLabel, onCancel: () => actions.onWrite(comment, () => undefined) }}
        />
    );
    return (
        <article className={`comment-card${comment.resolved ? " is-resolved" : ""}`} data-comment-id={comment.id}>
            <ActorAvatar actor={comment.author} size="md" tooltip={null} />
            <div className="comment-card-main">
                {comment.anchor && (
                    <div className="comment-anchor">
                        <p className="comment-anchor-quote">{`«${comment.anchor.quote}»`}</p>
                        <div className="comment-anchor-foot">
                            <Button
                                size="compact-xs"
                                variant="subtle"
                                color="gray"
                                leftSection={<IconCursorText size={13} stroke={1.8} />}
                                disabled={anchorMissing || !onShowAnchor}
                                onClick={() => onShowAnchor?.(comment)}
                            >
                                Показати в тексті
                            </Button>
                            {anchorMissing && <span className="comment-anchor-missing">Фрагмент змінено або видалено</span>}
                        </div>
                    </div>
                )}
                <div className="comment-card-head">
                    <span className="comment-card-author">
                        {/* The avatar already sits at the left edge of the card. */}
                        <ActorName actor={comment.author} size="sm" avatar={false} />
                    </span>
                    <Tooltip label={formatDateTime(comment.createdAt)} withArrow>
                        <time className="comment-card-time" dateTime={comment.createdAt}>
                            {formatRelative(comment.createdAt)}
                        </time>
                    </Tooltip>
                    {comment.editedAt && (
                        <Tooltip label={formatDateTime(comment.editedAt)} withArrow>
                            <span className="comment-card-time">{ui("змінено", "edited")}</span>
                        </Tooltip>
                    )}
                </div>
                {writing?.what === "edit" ? (
                    composer(ui("Змінений текст коментаря", "New text of the comment"), ui("Зберегти", "Save"), (body) => actions.onEdit(comment, body))
                ) : (
                    <div className="comment-card-body">
                        {splitMentions(comment.body).map((part, index) =>
                            typeof part === "string" ? (
                                part
                            ) : (
                                <span key={index} className="mention">
                                    @{part.name}
                                </span>
                            ),
                        )}
                    </div>
                )}
                {writing?.what === "reply" && composer(ui("Напишіть відповідь…", "Write a reply…"), ui("Відповісти", "Reply"), (body) => actions.onReply(comment, body))}
                {!writing && (resolve || reply || edit || remove) && (
                    <div className="comment-card-actions">
                        {reply && (
                            <Button size="compact-xs" variant="subtle" color="gray" leftSection={<IconArrowBackUp size={13} />} onClick={() => write("reply")}>
                                {ui("Відповісти", "Reply")}
                            </Button>
                        )}
                        {resolve && (
                        <Button
                            size="compact-xs"
                            variant="subtle"
                            color="gray"
                            leftSection={comment.resolved ? <IconRotate size={13} /> : <IconCircleCheck size={13} />}
                            onClick={() => actions.onToggleResolved(comment)}
                        >
                            {comment.resolved ? "Відкрити знову" : "Вирішити"}
                        </Button>
                        )}
                        {edit && (
                            <Button size="compact-xs" variant="subtle" color="gray" leftSection={<IconPencil size={13} />} onClick={() => write("edit")}>
                                {ui("Змінити", "Edit")}
                            </Button>
                        )}
                        {remove && (
                            <Button size="compact-xs" variant="subtle" color="gray" leftSection={<IconTrash size={13} />} onClick={() => actions.onRemove(comment)}>
                                {ui("Видалити", "Delete")}
                            </Button>
                        )}
                    </div>
                )}
            </div>
        </article>
    );
});
