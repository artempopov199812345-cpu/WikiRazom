# Comments and mentions

## Threads

A comment starts a thread, and replies join it: one level, so an answer to a reply lands in the same thread
(`comments.parent_id` always names the first comment). A thread is resolved as a whole, and a
reply to a resolved one opens it again.

| Action | Who |
|---|---|
| Comment, reply | `comment` on the page |
| Edit | The author, with `comment`; the comment then says "edited" (`edited_at`) |
| Delete | The author while nobody else has replied; an admin of the page at any time, with all the replies |
| Resolve, reopen | The author of the thread, or `edit` |

An author cannot delete a thread others have answered, because their words would go with it. A deletion is final; the audit
log keeps who deleted what (`comment.delete`), not the text.

Agents reply with `replyTo` of `add_comment` and see the thread of each reply in `list_comments`.

## Mentions

Typing `@` in the page editor or in a comment offers the people of the wiki. A mention is stored as an ordinary link:

```markdown
Ask [@Olena Koval](/u/<id>) about this.
```

Everything that reads or writes Markdown therefore keeps it without knowing about it. The id says who is meant; the name is
the one the person had when mentioned and does not follow a rename. A mention leads nowhere when clicked, and the Word
export writes the name as text. A comment is edited with "@Name" in place of the link (`web/src/mentionText.ts`). An "@Name"
typed by hand, without choosing the person, stays plain text. The list shows names alone, so two people of one name look the
same in it.

A mention and a reply are told to the people they concern ([notifications.md](notifications.md)).

## Confluence import

A reply joins the thread of the comment it answers. Replies imported before the wiki had threads join theirs on the next run.
An imported comment deleted in the wiki stays deleted: its record in `import_sources` then names the page (`forgetComments`). A mention of a person with an account becomes a mention; without one,
their name stays as text.
