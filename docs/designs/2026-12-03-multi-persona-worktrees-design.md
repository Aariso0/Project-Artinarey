# Multi-persona worktrees, mail loops and the worktree lock

**Date:** 2026-12-03
**Status:** Accepted for implementation
**Branch:** `common-pool`
**Depends on:** M2 mail and identity, M3 worktrees, M8 sessions, decisions 0004–0009

## Intent

Let several personas share one worktree, one active at a time, so a developer can hand work to a tester, receive the review by mail, and keep looping without a human moving files. The user stays the authority: they can stop, restart, lock, reorder and edit anything the agents produce.

## Model

### Persona

A persona has a stable ULID, a role, a display name, a home worktree and a todo note. The role chooses the role card and permissions; the name is how humans and agents refer to that person. Names are unique per project, default to `<role> A`, `<role> B`, and can be renamed.

The worktree binding no longer means ownership. It means **current holder**: the persona whose session tree may act in that worktree right now. `home_worktree_id` remains the stable membership. A persona holds at most one worktree at a time.

### Worktree lock

The lock is per worktree and has one holder at a time. It is derived from real session work, not from the binding and not from a timer:

1. The daemon marks a worktree locked when it starts or hands over a session tree.
2. The OpenCode plugin registers `ctx.session.hook("experimental.idle", ...)`. The hook reports `background[]`, which includes running shells and subagents. A non-empty list keeps the lock; an empty list reports the session tree idle.
3. The plugin reports the idle signal to the daemon keyed by the worktree marker.
4. The daemon also polls the parent session status as a fallback and releases the lock when the parent is idle and no activity was reported. The fallback is mandatory: the hook does not fire after an interruption or failure.
5. Idle releases the lock immediately. The next queued persona is then started.

The master lock is a user gate for newcomers. It does not interrupt the current holder and it blocks user-initiated new sessions as well. Only Stop is an escape from a stuck lock; there is no automatic hold timeout.

### Queue and parking

A persona that has wake-eligible mail but cannot take the worktree is queued in the daemon. The queue is FIFO by mail arrival, one entry per persona and worktree, and the GUI can reorder, jump or cancel entries. A parked agent is interrupted, not deleted; when the worktree frees, the daemon restarts it with continuation context. The user can always start a session ahead of the queue.

### Sessions

A wake reuses the persona's session in that worktree when the session was **created** less than one day ago. Older sessions are replaced. The user can force a new session at any time. An agent that is mid-turn is not prompted; it sees the mail in `inbox`. An idle agent receives the push prompt "you have new mail in Artinarey, check with MCP".

A reused session keeps its transcript but gets a new whole-worktree task plus shared-file claims, so a settled lease cannot silently disable the guard.

## Mail

### Addressing

Mail stays project-scoped. The stored address is a persona id: `from_id`, `to_ids`, `cc_ids`. The existing `from`, `to` and `cc` fields remain as display snapshots for old mail and for humans. `to_roles` and `cc_roles` record each recipient's role at send time, so a mail addressed to a persona that does not exist yet still tells the GUI which role to prefill when the user creates it. Read state and receipts are keyed by id, so renaming a persona changes nothing historical.

### Delivery

Only mail that asks for work wakes a session: `task`, `question` and `blocker`. `status`, `decision`, `note` and `receipt` stay silent. `cc` recipients wake as well. The push prompt only announces new mail; it never carries the body. `read_mail` remains the single place that marks a mail read, and `inbox` already lists unread newest-first with `include_read`.

### Permissions

A persona may mail personas whose home worktree is its own, plus `senior-dev`. Work requests are allowed inside that set. Multiple recipients are allowed. `senior-dev` lives in the main worktree, may be contacted by anyone and may be bound into any worktree as the coordinator.

### Unknown recipients

A mail may name a persona that does not exist. It is accepted as "queued, awaiting user" and waits forever. The GUI offers to create the persona from the mail's name and role, homed in the sender's worktree, and then forwards the mail.

### User edits

The user may mark a mail read or unread, delete it, or edit it in place. Every edit and delete asks for confirmation that names the change. This deliberately overrides the immutable-mail rule; the audit line records the user action.

## Prompting

Every role card gains two rules:

1. Mail only when the recipient must act and no other channel carries it. No thanks, no acknowledgements, no duplicates.
2. Use the structured shape: an imperative subject; an action with the exact step and acceptance criteria; a body with context, paths, commands and what done means; one recipient unless more are genuinely needed.

The wake prompt is short: the persona's name as a variable, its role and worktree, and "you have new mail in Artinarey; call `inbox`". The todo is read through a new read-only `todo` MCP tool.

## GUI

A new **Agents** tab lists every persona with name, role, project, home and current worktree, session state, queue position, and todo. It offers Stop, Restart, New session, Rename and Edit todo. Mail actions stay on the existing mail list. The todo is one file and last write wins; the user's save wins or loses like any other writer, with a warning.

Shortcuts extend the existing set: `Ctrl+5` Agents, `Ctrl+N` New session, `Ctrl+Shift+U` toggle read, `Ctrl+Shift+E` edit, `Ctrl+Shift+Backspace` delete. Existing bindings are unchanged.

## Invariants

- One active session tree per worktree. The daemon is the sole writer of store and registry.
- The daemon never prompts a session it does not hold the lock for.
- Mail and todo are still secret-screened and size-capped.
- Unknown personas, occupied worktrees and rejected mail return typed errors.

## Risks

- `experimental.idle` is experimental. The daemon must probe it at startup; if the installed OpenCode build lacks it, the lock degrades to parent-status polling, which cannot see a lone subagent.
- Moving read state and receipts from role to id touches mail, unread counts and every mail test.
- In-place mail edits can leave a receipt pointing at rewritten mail. Accepted.
- Boot never auto-starts pending wakes; the user starts them with a button.

## Non-goals

- Cross-project mail.
- Two active personas in one worktree.
- Automatic recovery of queued wakes on daemon boot.
- New content validation for mail beyond the existing rules.
- Replacing the lease guard; the lock serialises a worktree, the lease still serialises shared files across worktrees.
