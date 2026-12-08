# 0001: Docs layout

- Status: accepted
- Date: 2026-12-01

## Context
Agents work in separate worktrees and do not share working files until a branch is merged. Universal decisions need one predictable place inside the worktree where the decision was made, plus an index so an agent or human does not have to read every file to find one decision.

## Decision
Decisions live under `docs/<feature>/` in the worktree where they are made. `docs/index.md` is the entry point for finding decisions. Other worktrees see the decision after the branch is merged by the user.

## Alternatives considered
Writing directly into the main checkout would make decisions visible immediately, but it would bypass the lease and make a worktree's uncommitted work affect other branches. A single flat `docs/` folder would work for small projects but would become hard to scan as features grow.

## Consequences
Every agent must read `docs/index.md` before starting major work and add new decisions to the relevant feature folder in its own worktree. A decision is not universal across worktrees until the user merges that branch.
