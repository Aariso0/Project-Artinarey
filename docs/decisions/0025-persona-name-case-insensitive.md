# 0025: Persona names compare case-insensitively

- Status: accepted
- Date: 2026-12-05

## Context
Mail resolution matched persona names case-insensitively, but the registry's `UNIQUE(project_id, name)` used SQLite's case-sensitive `BINARY` collation. A project could therefore hold `Dev` and `dev`, and mail addressed to one of them could resolve to the other. The same mismatch applied to creation, rename, and the legacy-row migration.

## Decision
A persona name is compared case-insensitively everywhere. The `personas.name` column is `COLLATE NOCASE`, so `UNIQUE(project_id, name)` rejects two names that differ only by case on creation and rename. `createPersona` still rejects a second `senior-dev` per project. The legacy migration renames collisions with a numeric suffix while keeping every persona id, and it runs in a transaction so a failed attempt leaves the registry retryable.

## Alternatives considered
Lowercasing every stored name was rejected because it would rewrite display names and legacy mail. Comparing names in application code only was rejected because SQLite would still accept equivalent rows. Case-sensitive uniqueness was rejected because it contradicts the existing mail resolution.

## Consequences
`Dev` and `dev` cannot both exist in one project; the second `INVALID_INPUT` comes from the unique constraint. Mail resolution and the registry now agree on what counts as the same name. The migration keeps ids stable for bindings, sessions, mail, and read state.
