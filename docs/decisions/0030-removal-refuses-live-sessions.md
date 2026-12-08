# 0030: Removal and force release refuse a worktree with a live session

- Status: accepted
- Date: 2026-12-08

## Context
A worktree removal deletes its registry session rows. A force release freed the binding without checking whether a process still ran, so a CLI `worktree remove` or `worktree delete` could pass the binding guard and delete rows for a session that was still writing in the folder. The GUI removal paths already stop sessions first; the core removal calls did not enforce that.

## Decision
`releaseWorktreeForce`, `unregisterWorktree` and `removeWorktree` refuse a worktree whose registry has an unended session. The refusal uses `DIRECTORY_BUSY` and changes nothing. Removal callers that can stop sessions, such as the GUI, stop them before calling these functions. The CLI removal commands therefore refuse instead of orphaning a live process.

## Alternatives considered
Adding the guard only to the CLI was rejected because the GUI and the tool server call the core functions directly. Stopping sessions inside core removal was rejected because core has no supervisor and must stay process-agnostic. Treating any session row as dead was rejected because an unended row is the daemon's record of a live run.

## Consequences
A stale unended row blocks removal until the daemon's startup adoption ends it or the user stops it. Force release can no longer free a worktree while its session is live; that is intentional, because releasing it let removal delete the live row.
