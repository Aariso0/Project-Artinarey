# 0014: The worktree lock follows the live session tree

- Status: accepted
- Date: 2026-12-03

## Context
Several personas can now take one worktree, but only one may work at a time. A lock derived from a single session's status is wrong when that session starts subagents or background shells: the parent can be idle while a child still edits files. The daemon also deliberately treats its own registry, not the vendor session list, as the truth about sessions it created.

## Decision
The lock is per worktree and is derived from the live session tree. The OpenCode plugin registers `ctx.session.hook("experimental.idle", ...)`; the hook reports `background[]`, which includes shells and subagents, and an empty list reports the tree idle. The plugin forwards that signal to the daemon keyed by the worktree marker. The daemon also polls the parent status as a fallback, because the hook does not fire after an interruption or failure, and releases the lock after a fallback idle. A missing experimental hook degrades to parent-status polling and is reported once.

The master lock is a user gate for newcomers. It does not interrupt the holder, and it also blocks user-initiated new sessions. It is persisted per worktree. Stop is the only escape from a stuck lock; there is no automatic hold timeout.

## Alternatives considered
Trusting the vendor session list was rejected because the daemon does not use it and it may not list child sessions. A per-session busy check was rejected because subagents outlive the parent turn. A timed lease was rejected by the user in favour of Stop.

## Consequences
The plugin gains an idle event and a startup probe. An interrupted holder is released by the poll, not the hook. A hung vendor can hold the worktree until the user stops it.
