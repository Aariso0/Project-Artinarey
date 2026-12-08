# 0005: Destructive CLI actions need --yes

- Status: accepted
- Date: 2026-12-01

## Context
The CLI already asks for `--yes` before creating a new worktree because that writes files into a repository. Worktree deletion and project deletion are harder to undo, so an accidental keypress should not remove a checkout.

## Decision
`artinarey worktree delete <name>` and `artinarey project delete <id>` refuse to run without `--yes`. `worktree remove` and `project remove` are unregister-only and need no confirmation.

## Alternatives considered
Deleting immediately would match the old `worktree remove` command, but it would keep a destructive default and surprise users who expect the new mild action.

## Consequences
Scripts must pass `--yes` explicitly. Usage output names the flag, and a missing flag returns code 2 without changing folders or registry rows.
