# 0009: Worktree removal detaches personas

- Status: accepted
- Date: 2026-12-02

## Context
A Chat session binds its persona to the worktree and keeps the binding after the session stops. The GUI remove and delete worktree actions stopped the running sessions first but left that binding in place, so the core removal guards refused every worktree a persona had ever used, and the GUI had no way to release or delete a persona. A persona whose home worktree was removed while unbound kept a dangling home and could never start a Chat again. Separately, the GUI New session call passed the latest session id where the daemon expects a worktree id, so every restart with an existing session failed.

## Decision
Stopping a session releases the worktree binding that the session's launch created; a binding that predated the session stays. GUI worktree remove and delete first stop the running sessions, then release any remaining binding on the worktree and set the home of every persona homed in it to null, so no persona keeps pointing at an unregistered worktree. The confirmation copy for both actions says that personas homed there are unassigned. An unassigned persona picks a free worktree at its next Chat. The GUI New session call sends only the project, role and confirmation flag; the daemon keeps refusing a restart whose worktree id does not match the latest session.

## Alternatives considered
Deleting personas with the worktree would destroy data the user did not ask to remove. Leaving the binding would keep the new actions dead for every used worktree. Passing the worktree id from the GUI is impossible because the thread snapshot carries only a session id.

## Consequences
A stopped Chat frees its worktree for other personas, matching what the CLI run already did on exit. Removing a worktree leaves its personas idle and unassigned instead of blocking the action. The daemon-side worktree mismatch check stays as a backstop against a wrong restart target.
