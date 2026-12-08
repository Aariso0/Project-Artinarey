# 0019: Several personas may share a role; the name is the identity

- Status: accepted
- Date: 2026-12-03

## Context
The registry used to allow one persona per role per project, and both the window and the CLI refused a second persona with the same role. The new model needs several developers and several testers in one project, each with its own name and worktree, while the senior dev stays a single coordinator.

## Decision
The role is a capability card, not an identity. A project may hold any number of personas per role; only the name is unique per project, and the name defaults to `<role> A`, `<role> B`, `<role> C`. One `senior-dev` persona per project is still enforced, because the coordinator role has a single mailbox and a single set of powers. The window and the CLI create a persona without a name only through the default, so the letter suffix always appears.

## Alternatives considered
Keeping one persona per role was rejected because the letter suffix in the default name is only useful with several personas of the same role. Numbering personas by role alone was rejected because a rename to a free `<role> X` would collide with an existing name.

## Consequences
The registry's unique key is the name, not the role. The GUI and the CLI accept a second developer; a taken name returns `INVALID_INPUT`. Mail and receipts keep working because they address personas by id.
