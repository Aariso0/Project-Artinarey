# 0023: My mail tab reads bodies on demand

- Status: accepted
- Date: 2026-12-04

## Context
The window could list mail addressed to a persona, but it could not show the report text. `gui.mail` deliberately returns metadata only, and its snapshot guard rejects any field named `body`. The user needs the senior dev and other personas to be able to report back, and a report is unreadable without its body.

## Decision
The workspace gains a `My mail` tab that always queries mail addressed to `user`, independent of the sidebar recipient and reader filters. The list stays metadata-only. Selecting a message calls `gui.mailBody`, which reads one file and returns its body only when the user is one of its recipients; any other id is refused and an unknown id is not found. Opening an unread message marks it read for the user through the existing `gui.mailRead` path. The tab is a log: it does not edit or delete mail.

## Alternatives considered
Adding `body` to `gui.mail` was rejected because every list response would carry private text and the metadata-only guard would have to be weakened for all rows. Showing subjects and metadata without bodies was rejected because the report is the reason the mail exists. A separate mail store or a window-owned read cache was rejected because the daemon already owns the files and the index.

## Consequences
`gui.mailBody` and `GuiMailBody` join the GUI contract; the daemon tests check that another persona's mail is refused and a missing id is not found. The snapshot loads a second mail query for the user, so `Snapshots` carries both `mail` (the current scope) and `myMail` (always the user's own). The tab badge counts the user's unread mail. Mail list responses remain body-free.
