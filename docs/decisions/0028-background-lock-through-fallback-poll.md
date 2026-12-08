# 0028: Background work keeps a lock through the fallback poll

- Status: accepted
- Date: 2026-12-08

## Context
Decision 0018 lets the fallback poll release a worktree when the parent session is idle and no child session is busy. Background shells are not child sessions, so the poll could release a worktree whose shell still runs. The idle hook reports those shells in the background list, but the poll ignored the list. Releasing the lock also drains the wake queue, so queued work could start in a worktree that is still in use.

## Decision
The daemon records the idle hook's background list on the worktree lock. The fallback poll does not release a lock while that list is nonempty, regardless of the parent status or the child check.

The list is a snapshot of the last idle report. A later idle report replaces it, so a report with an empty background list clears it and lets the poll release the lock. Until such a report arrives, the lock stays held: keeping a worktree busy is safer than letting a second persona write into it.

## Alternatives considered
Releasing on the parent status alone was rejected because shells are invisible there. Treating the background list as permanent was rejected because the worktree could never be reused. Polling the vendor for each background entry was rejected because the plugin reports entry kinds that the daemon does not need to interpret, and the idle hook already carries the completion signal.

## Consequences
A build without the idle hook never populates the background list, so its poll behaves as before. A hook that reports background work must report again when that work finishes; otherwise the worktree stays locked until the session stops.
