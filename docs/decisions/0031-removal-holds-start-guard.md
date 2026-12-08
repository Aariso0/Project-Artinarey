# 0031: Removal holds a start guard until it finishes

- Status: accepted
- Date: 2026-12-08

## Context
A worktree removal stopped its running sessions and then unregistered the worktree. Stopping a session released its worktree lock, and releasing the lock immediately processed the wake queue. The queue could start a replacement session in the worktree before the stop call returned. Removal still held the session list it read before the stop, so it could unregister a folder while the replacement process was starting there. Project removal had the same gap across all of its worktrees.

## Decision
The supervisor keeps a removal guard for the scope being removed: a project or a single worktree. While the guard is held, the wake queue defers that scope and `startForUser` and `requestSession` refuse new work with `DIRECTORY_BUSY`. The GUI removal handlers hold the guard before they cancel launches and list sessions, and keep it through the stop and the registry change. The guard is released in a `finally`; release resumes the eligible queued work only for scopes that still exist, so a successful removal has nothing to restart and a failed one continues where it left off.

## Alternatives considered
Re-reading the session list after each stop was rejected because a replacement can start between the last read and the removal. Stopping sessions without releasing their locks was rejected because removal runs after the stop and needs the session rows gone, not a lock kept alive. A process-wide stop flag was rejected because it would block unrelated projects.

## Consequences
A removal briefly refuses other Chat and wake starts in its scope instead of letting one race the deletion. A failed removal reopens the scope and processes the queued work. The guard is in-memory, so a daemon restart still relies on startup reconciliation, as before.
