# 0016: Unknown recipients wait for the user; the user may edit mail

- Status: accepted
- Date: 2026-12-03

## Context
Mail validation rejects unknown recipients, so a mail can never arrive for a persona that does not exist. The user wants a popup that creates the missing persona from the mail and then forwards it. The user also wants to mark mail read or unread, delete it, and edit it, even though mail files are written once, mode 0444, and referenced by receipts.

## Decision
A mail to an unknown name is accepted and reported to the sender as "queued, awaiting user"; it waits forever. The GUI offers to create the persona from the mail's name and role, homed in the sender's worktree, then forwards the mail. The user may mark a mail read or unread, delete it, or edit it in place, always behind a confirmation that names the change. The audit line records the user action.

## Alternatives considered
Rejecting unknown names was rejected because it makes the popup unreachable. Expiring the queued mail was rejected by the user. Refusing edits because of immutability was rejected by the user, who accepts rewriting history with a warning.

## Consequences
Read state stays keyed by mail id, so an edited mail that was already read is not pushed again unless the user marks it unread. A deleted mail leaves its id in other threads and receipts. The queue must skip a mail that was read, deleted or rerouted before its wake runs.
