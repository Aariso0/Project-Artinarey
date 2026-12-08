# 0012: Only work-asking mail wakes an agent

- Status: accepted
- Date: 2026-12-03

## Context
`mark_done` sends an automatic `receipt` mail to the sender. If every mail woke its recipient, every completion would start the other agent, and `status`, `note` and `decision` traffic would create sessions that have nothing to do. The user still needs a push so an idle agent learns about new work without polling.

## Decision
`task`, `question` and `blocker` wake. `status`, `decision`, `note` and `receipt` never wake. `cc` recipients wake. The pushed prompt only says "you have new mail in Artinarey, check with MCP"; the body is read through `read_mail`, which remains the single place that marks mail read. A mid-turn agent is not prompted because it will see the mail in `inbox`.

## Alternatives considered
Waking on every mail was rejected as a receipt and status storm. Carrying the body in the prompt was rejected because it duplicates the read path and cannot display read/unread correctly. Polling only was rejected because an idle agent would never start.

## Consequences
The daemon reads unread wake-eligible mail per recipient. Read state stays agent-driven. A user can mark a queued mail read to stop its wake. `assign_task` and `request_scope` wake only after the index rebuild succeeds; when `assign_task` is retried after an index failure, the retry wakes the already-written notification instead of sending another.
