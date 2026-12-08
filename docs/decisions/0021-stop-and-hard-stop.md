# 0021: Stop interrupts once; a hard stop ends the record

- Status: accepted
- Date: 2026-12-03

## Context
The user asked for a stop that is a one-shot interrupt rather than a pause: the session survives and "continue" resumes it. Worktree deletion needs the opposite: no session may survive the folder it works in. One stop path cannot serve both.

## Decision
The ordinary stop interrupts the vendor session, ends the session row as `stopped` and keeps the row and the vendor session id. A persona whose stopped session is younger than a day is resumed in that same vendor session, which is what "continue" means. A second path, the hard stop, ends the row as `failed` and is used where the worktree goes away: worktree deletion, project deletion and worktree removal.

## Alternatives considered
Deleting the row on every stop was rejected because continue would then start from nothing. Keeping a paused state that survives a daemon restart was rejected because the user asked for a one-shot interrupt, not a durable pause. Reusing the stop path for deletion was rejected because a deleted worktree must not keep a resumable session pointing at it.

## Consequences
The daemon exposes two stop paths. The wake path and the Chat path reuse stopped sessions younger than a day; the hard stop makes a session ineligible for reuse. A session with a stop in progress rejects a second stop, because a stop that did not run must not release a binding a replacement launch now owns. A binding is also kept while an in-flight launch still reserves its persona. When an interrupt is not confirmed, the worktree lock, session record, lease and binding stay in place; a wake that needed to park that session stays queued instead of starting a replacement. A follow-up Chat to an idle but still running session takes the worktree lock, restores the binding and claims the shared files before the prompt is sent, so its turn is protected like a first Chat.
