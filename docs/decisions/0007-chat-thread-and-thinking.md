# 0007: Chat thread and thinking state

- Status: accepted
- Date: 2026-12-02

## Context
Chat previously showed only protocol notices such as "Sent to the live session." or "Started session ...". The user needs to see the real generated replies from the agent session and know when that session is still thinking.

## Decision
The daemon reads the selected persona's latest OpenCode session transcript with `GET /api/session/{sessionID}/message` and its status with `GET /api/session/{sessionID}`. User and assistant text parts are returned to the window as a real thread. Thinking is true only while the vendor status is `busy` or `retry`, and the window shows a quiet spring entrance plus a gentle pulse that stops under reduced motion. Synthetic send, start and approval notices remain as system entries in the thread but are never presented as generated replies.

## Alternatives considered
Reading the agent's role-card todo or session log would be indirect and could show stale text. Treating every running registry session as thinking would keep the indicator on after the agent finished its turn.

## Consequences
Chat polls the daemon while the Chat section is open, so a reply appears without a manual refresh. Transcript reads are scoped to the selected project and persona. A transcript read failure leaves the last displayed thread unchanged.
