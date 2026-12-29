/**
 * What a notification says, in both languages of the wiki: the same words in the list (the browser bundle uses this as
 * well) and in the mail. Present tense throughout: in Ukrainian it does not depend on the gender of the person.
 */
export const NOTICE_KINDS = ["mention", "reply", "comment", "update", "new_page", "acknowledgement", "proposal_accepted", "proposal_rejected"] as const;
export type NoticeKind = (typeof NOTICE_KINDS)[number];

const TEXT: Record<NoticeKind, (who: { uk: string; en: string }) => [uk: string, en: string]> = {
    mention: (who) => [`${who.uk} згадує вас`, `${who.en} mentions you`],
    reply: (who) => [`${who.uk} відповідає в обговоренні`, `${who.en} replies in a discussion`],
    comment: (who) => [`${who.uk} коментує`, `${who.en} comments`],
    update: (who) => [`${who.uk} змінює сторінку`, `${who.en} changes the page`],
    new_page: (who) => [`${who.uk} публікує нову сторінку`, `${who.en} publishes a new page`],
    acknowledgement: (who) => [`${who.uk} просить ознайомитися`, `${who.en} asks you to acknowledge the page`],
    proposal_accepted: () => ["Вашу пропозицію прийнято", "Your suggestion is accepted"],
    proposal_rejected: () => ["Вашу пропозицію відхилено", "Your suggestion is declined"],
};

/** The words before the title. `name` is null for an account that no longer exists. */
export function noticeText(kind: NoticeKind, name: string | null, changes = 1): [uk: string, en: string] {
    const [uk, en] = TEXT[kind](name === null ? { uk: "Хтось", en: "Someone" } : { uk: name, en: name });
    return kind === "update" && changes > 1 ? [`${uk} (змін: ${changes})`, `${en} (changes: ${changes})`] : [uk, en];
}

/** Where a notification leads. */
export function noticeHref(notice: { pageId: string | null; commentId: string | null; proposalId: string | null }): string {
    if (notice.proposalId) return `/proposals/${notice.proposalId}`;
    return notice.commentId ? `/p/${notice.pageId}?comment=${notice.commentId}` : `/p/${notice.pageId}`;
}
