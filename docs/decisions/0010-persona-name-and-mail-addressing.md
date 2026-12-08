# 0010: Persona names address mail, ids identify it

- Status: accepted
- Date: 2026-12-03

## Context
Mail was addressed to roles (`knownPersonas`, `addressedTo`, `mail_read.persona`, `receiptExists`). A project can now hold several developers or testers who work in different worktrees, so a role no longer names one person. The user wants stable names such as `developer A` and `developer B`, renameable in the GUI, and the stored mail must not be rewritten when a name changes.

## Decision
Mail stores a stable persona id (`from_id`, `to_ids`, `cc_ids`) as the address. The name is a display field, unique per project, defaulting to `<role> A`, `<role> B`. `to_roles` and `cc_roles` keep each recipient's role at send time so an unknown recipient still carries the role the GUI needs. Renaming changes the persona record only; read state and receipts key off the id. Legacy mail without ids still resolves through its role and name fields.

## Alternatives considered
Storing the name as the address was rejected because a rename would rewrite immutable mail, scramble the read journal and break receipts. Keeping the role as the address cannot distinguish two developers. A free-form name with no uniqueness made `to` ambiguous inside a project.

## Consequences
The mail schema, index, unread count and receipt check gain ids. `UNIQUE(project_id, name)` and a legacy-row migration are required. Renaming to a taken name returns `INVALID_INPUT`.
