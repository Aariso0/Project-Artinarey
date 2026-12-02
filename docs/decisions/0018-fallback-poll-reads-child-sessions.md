# 0018: The fallback poll reads the vendor's child sessions

- Status: accepted
- Date: 2026-12-03

## Context
The idle hook is experimental and may be missing from the installed OpenCode build. Decision 0014 then falls back to the parent session status, but a parent session can be idle while a subagent still edits files in the worktree. Releasing the lock in that window would let a second persona write into the same worktree, which is exactly what the lock exists to prevent.

## Decision
The fallback poll reads the parent status and the vendor's child sessions. The daemon asks the vendor for the sessions whose parent is the locked session (`GET /api/session?parentID=`) and keeps the lock while any child is busy or retrying. The poll only acts on a lock that has been held for a short grace period, so a prompt that has not reached the vendor yet is never mistaken for an idle tree. The plugin still reports the background list, and the daemon records it on the lock.

## Alternatives considered
Trusting the parent status alone was rejected because a lone subagent is invisible there. Dropping the lock on any vendor error was rejected because an unreachable vendor is not an idle agent. A fixed timeout after the hook reported background work was rejected because a long subagent run would lose the worktree mid-flight.

## Consequences
The daemon adapter gains one vendor call per poll. A build without the hook still keeps a subagent's worktree busy, at the price of one extra request per locked worktree every few seconds.
