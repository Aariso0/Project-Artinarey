# 0008: Chat new session

- Status: accepted
- Date: 2026-12-02

## Context
A live Chat session can finish its assigned work while remaining open. The user wants to start a fresh session for the same persona, in the same worktree, carrying the same first-prompt context, without manually stopping the old session first.

## Decision
The New session action asks the daemon to stop the persona's running Chat session and start a replacement in the same worktree. The first prompt keeps the same role card, todo, handoff and worktree context, and adds a continuation message that tells the persona to resume the last thing it was doing and ask the user for further instructions. If the vendor status is `busy` or `retry`, the daemon returns `NEEDS_CONFIRMATION` until the user confirms; an idle session is stopped without a prompt. The window shows its own confirmation when the displayed thinking state is true, and also handles a daemon `NEEDS_CONFIRMATION` race.

## Alternatives considered
Appending the continuation message to the existing session would keep stale context and would not reset the first prompt. Deleting the worktree would discard uncommitted work and break the requirement to stay in the same worktree.

## Consequences
A confirmed restart settles the old Chat task and lease before the new session claims them. The new session keeps the persona's home worktree, or rehomes it to the previous session's worktree when they differ. A refused confirmation leaves the old session running.
