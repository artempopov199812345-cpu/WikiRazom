# Notifications

The bell shows what concerns a person: here in the wiki, and by mail for what is addressed to them. Agents get no
notifications; what an agent does is told to people like anybody's work.

## What is told, and to whom

| Kind | When | To |
|---|---|---|
| `mention` | "@Name" appears in a published page or in a comment. A later edit tells only the people it adds | The person mentioned |
| `reply` | A reply joins a discussion | Everyone who has written in it |
| `comment` | A comment on a page | Followers of the page |
| `update` | The title or the text of a page changes, a restored version and an accepted suggestion included | Followers of the page |
| `new_page` | A page is published, or a branch is copied (one notification, for its first page) | Followers of the space |
| `acknowledgement` | A page asks people to acknowledge it, or reminds them | Those asked who have not acknowledged it |
| `proposal_accepted`, `proposal_rejected` | A suggestion is closed | Its author |

- Nobody is told of what they did themselves, nor a reviewer of the change they have just accepted.
- One action gives a person one notification, for the first reason above that fits: someone mentioned in a new comment on a
  page they follow gets `mention`, not `comment` as well.
- Several changes of a page in a row are one notification with their number, until it is read. Tags, the icon, the cover and
  a save without changes are not told.
- A draft is told of when it is published, with everyone it mentions. A page that goes back to a draft and is published again
  is told of as a change from the text it was last published with. The audit log tells which text that was: once
  `audit.retentionDays` has removed the entry, the page is announced as new.
- An import from another wiki tells nobody.

A notification is written in the transaction of the action, so neither exists without the other. Access is checked when it
is shown or mailed, not when it is written: a page closed to the person, or in the trash, takes its notifications out of the
list and the count, and they come back with the access. The outcome of a person's own suggestion always stays.

## Following

Creating, editing, copying or commenting on a page follows it. "Follow" on a page or a space does it by hand; a space is
followed for its new pages, not for every change in it. Whoever stops following is not signed up again by taking part
(`watches.active = FALSE` remembers it). People who wrote pages before the wiki had notifications follow them from their next
edit or comment.

## Reading

Opening a notification reads it, and opening a page reads what is told of the page itself. Notifications about comments are
read by opening the comment; a request to acknowledge a page also by acknowledging it. An unread request is shown only while
the page asks that person: not after the page stops asking, the person leaves the group asked, or the feature is turned off.
"Mark all as read" reads what is on screen; something that has come since
is shown first. The count looks at the newest 100 unread ones. Read notifications are deleted 90 days after they were read,
unread ones stay.

"Remind" beside the tally of an acknowledgement asks again those who have not acknowledged, except people asked or reminded
within the last hour (audit `acknowledgement.remind`).

## Mail

Mail is optional and off by default: the bell works without it, and people are not offered a choice they cannot use. To turn
it on, an administrator opens the "Mail" section of the settings, fills in the mail server and a sender (`digest.smtpHost`,
`digest.smtpFrom` or the SMTP user), sends a test letter to their own address, and switches `notifications.mailEnabled` on.
The links in letters need `general.publicUrl`. The section names what is still missing, and why the last letter failed.

Each person then chooses on the notifications page: nothing, what is addressed to them (`mention`, `reply`,
`acknowledgement`; the default), or everything. A letter goes out two minutes after the notification, ten for a changed page,
and only if it is still unread and the person can still open the page. It holds the text of the comment, a link, and the name
of whoever did it.

While mail is off or a setting is missing, letters that fall due are dropped, so turning mail on does not send old news. A
failed letter is tried again after 2, 10, 60 and 360 minutes and then given up; the notification stays in the list. An address
the server refuses does not hold up the letters to others. One process sends the mail, as with webhooks. The SMTP password is
stored encrypted, like every secret of the settings ([settings.md](settings.md)).
