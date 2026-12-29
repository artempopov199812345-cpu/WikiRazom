/**
 * The unsent comment of a page: its text and whether a send is in flight. The page screen owns it, not the composer:
 * below 1200px the composer lives in a drawer that unmounts its content on close, and the rail composer unmounts when the
 * page leaves view mode. Pure rules here, so they can be tested without a browser.
 */
import type { Person } from "../../../../../server/src/content/mentions.js";
import { editMentions, type MentionText } from "../../../mentionText.js";

export interface CommentDraft extends MentionText {
    /** A send is in flight. Kept with the text, so a reopened composer does not send the same comment twice. */
    sending: boolean;
}

/** The draft after typing, with the person just chosen after "@" if there was one. */
export function typeText(draft: CommentDraft, text: string, picked?: Person): CommentDraft {
    return { ...draft, ...editMentions(draft, text, picked) };
}

export const EMPTY_COMMENT_DRAFT: CommentDraft = { text: "", sending: false };

/** The draft when a send starts: the text stays until the send succeeds. */
export function startSending(draft: CommentDraft): CommentDraft {
    return { ...draft, sending: true };
}

/**
 * The draft when a send ends. `sent` is the trimmed text that was sent. The text is removed only when the send succeeded
 * and the reader has not typed anything new meanwhile; a failed send keeps the text so it can be sent again.
 */
export function finishSending(draft: CommentDraft, sent: string, ok: boolean): CommentDraft {
    const cleared = ok && draft.text.trim() === sent;
    return cleared ? EMPTY_COMMENT_DRAFT : { ...draft, sending: false };
}

/** A reply or an edit being written in the card of a comment. */
export interface CardDraft {
    what: "reply" | "edit";
    draft: CommentDraft;
}

/** Cards being written in, by comment id. Owned by the page screen, as the unsent comment is. */
export type CardDrafts = Readonly<Record<string, CardDraft | undefined>>;

/** The card after a change of its draft: closed once the text was sent, open while there is something newer in it. */
export function nextCardDraft(card: CardDraft, draft: CommentDraft): CardDraft | undefined {
    return card.draft.sending && !draft.sending && !draft.text ? undefined : { ...card, draft };
}
