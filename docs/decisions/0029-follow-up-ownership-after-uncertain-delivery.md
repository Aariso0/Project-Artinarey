# 0029: A dispatched follow-up keeps the worktree until execution ends

- Status: accepted
- Date: 2026-12-08

## Context
A follow-up Chat prepares the worktree lock, binding and task lease before it prompts the vendor. If the prompt call throws before dispatch, nothing runs and the preparation must roll back. If the prompt was already handed to the vendor and the response is lost, the agent may still execute. Rolling back then would free the lock and lease while the agent writes files, and a later wake or another worktree could take them.

## Decision
The follow-up path records whether `sendPrompt` was dispatched. A failure before dispatch keeps the existing rollback: restore the previous lock, undo a claimed binding and settle a task created for this attempt. A failure after dispatch retains the lock, binding and task lease, and the attempt reports success so it is not prompted again. Only a confirmed interrupt, the idle path or the stop path releases that ownership.

## Alternatives considered
Retrying every failed prompt was rejected because a lost response is not proof that the vendor ignored the prompt, so a retry could duplicate work. Rolling back after dispatch was rejected because it breaks the lock's guarantee during a live agent turn. Waiting indefinitely for the response was rejected because the vendor may never answer.

## Consequences
The daemon can hold a worktree locked after a transport error until the session reports idle or the user stops it. That is the same ownership rule the first prompt and a delivered follow-up already follow, so the stop and poll paths need no new release mechanism.
