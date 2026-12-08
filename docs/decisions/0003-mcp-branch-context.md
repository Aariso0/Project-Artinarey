# 0003: MCP branch context

- Status: accepted
- Date: 2026-12-01

## Context
MCP context must tell an agent which branch it is on and what work is in progress before it starts changes worth mentioning. `todo.md` is already maintained by the agent through `update_todo`, and the registry already stores each worktree's branch.

## Decision
`roster()` returns a `branch` from the persona's home worktree and a short `focus` extracted from the first `Doing:` or `Next:` line of that persona's `todo.md`. `check_in` includes both in the MCP roster text for every persona.

## Alternatives considered
Reading only `status.md` would report finished work rather than current work. Reading the live session transcript would be expensive and would couple MCP context to a vendor API.

## Consequences
Agents are expected to keep `todo.md` current as work changes. A persona with no home worktree reports no branch; a persona with no `Doing:` or `Next:` line reports no focus.
