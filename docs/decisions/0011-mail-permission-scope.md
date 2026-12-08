# 0011: Mail is limited to the home worktree plus the senior dev

- Status: accepted
- Date: 2026-12-03

## Context
The old rule let a non-`senior-dev` mail only `senior-dev`, `user`, or someone with a shared task, and `send_mail` passed `sharedTasks: []`. A developer could therefore never mail the tester who shares its worktree, which is the loop the product now needs. A free-for-all inside a project would let one worktree's agent pull another worktree's people into unrelated work.

## Decision
A persona may mail personas whose `home_worktree_id` is its own, plus `senior-dev`. Work requests are allowed inside that set. Multiple `to` recipients are allowed and `cc` wakes. `senior-dev` is homed in the main worktree, may be contacted by anyone, and may be bound into any worktree as the coordinator.

## Alternatives considered
Any persona in the project was rejected because names alone do not prove the recipient belongs to the worktree. Keeping the shared-task rule was rejected because the loop never opens that path. Forbidding work requests was rejected because it makes `task` mail meaningless.

## Consequences
Mail validation reads the recipient's home worktree. Unknown recipients are handled separately as pending user creation. The senior dev is the only cross-worktree address.
