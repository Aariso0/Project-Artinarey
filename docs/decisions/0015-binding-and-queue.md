# 0015: The binding is the current holder; the queue is the daemon's

- Status: accepted
- Date: 2026-12-03

## Context
The registry binds exactly one persona to a worktree and the shim resolves identity from that binding and the directory marker. A worktree now hosts several personas, but only one at a time. A many-to-many membership table would break `attach`, `check_in`, the plugin and every tool authorization, because MCP gives the tool server no reliable session context.

## Decision
Keep the binding one-to-one and redefine it as the current holder. `home_worktree_id` stays the stable membership. A handoff waits for the lock, moves the binding to the target persona, starts or prompts the session, and restores the previous binding if the launch fails. The queue is daemon state: FIFO by mail arrival, one entry per persona and worktree, parked by interruption and resumed with continuation context. The user can jump, reorder or cancel entries. Boot never starts pending wakes; the user presses a button.

## Alternatives considered
A membership table was rejected because identity is directory-based. Moving the binding at every mail without a lock was rejected because two sessions could resolve the same identity. Auto-starting pending wakes on boot was rejected because a restart would surprise the user with sessions they did not ask for.

## Consequences
"Bound" in the GUI means "active now"; home is the stable label. Every handoff writes the binding. A failed launch must roll it back.
