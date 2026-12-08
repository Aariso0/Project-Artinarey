# 0034: Unknown mail recipients stay pending, aligned, and resolve on creation

- Status: accepted
- Date: 2026-12-09

## Context

Decision 0016 accepts mail for a persona that does not exist yet and reports it as
"queued, awaiting user". The implementation stored ids only for known recipients
and dropped unknown ones, so the sender was told `Sent`, the GUI could not show
who was still waiting, and creating the missing persona did not make the mail
deliverable. A mixed list (`Lead`, `ghost`) was worse: `addressedTo` saw the
known id and stopped matching names for the whole message, so `ghost` could
never receive it.

## Decision

A new mail stores one id per address. A known recipient stores its persona id or
`user`; an unknown name stores the `-` pending marker, so `to`, `to_ids` and
`to_roles` stay aligned. `pendingRecipients` and `deliveredRecipients` read that
alignment.

`addressedTo` compares per position when the lists are aligned. A pending slot
matches nobody until `resolvePendingMail` replaces it. That function runs when a
persona is created (CLI `persona new`, `gui.createPersona`, `claim_persona`), and
rewrites the matching pending slot to the new persona id. The caller rebuilds the
index so the GUI and the wake scan see the new recipient.

Legacy mail kept only resolved ids. When lengths differ, the resolver rebuilds
alignment from `to_roles` (a non-empty role consumes the next stored id); if the
roles are missing the mail is left untouched and keeps the old id-or-name rule.

The `send_mail` reply names delivered and queued recipients separately. The GUI
mail row carries the pending names and shows an "awaiting" chip.

## Alternatives considered

- Rejecting unknown recipients: rejected by decision 0016; the user wants to
  create the persona from the mail instead of bouncing it.
- A new frontmatter field for pending names: rejected because `to_ids` can hold
  the alignment itself, and new columns would need an index migration while the
  existing lists already describe every address.
- Auto-waking the new persona on creation: rejected because creation can come
  from a generic dialog, and starting a session must stay a user action. The
  resolved mail appears in pending wakes for the user to start.

## Consequences

The sender, GUI and wake scan agree on which addresses are waiting. After the
user creates the persona, the mail becomes addressed by id and appears in that
persona's pending wakes. Mail written before this change keeps working through
the legacy rule; only rebuilding `to_roles`-carrying mail can align it.
