# 0022: Composed role cards

- Status: accepted
- Date: 2026-12-04

## Context
The four committed role cards repeated the same rules and were too vague to act on; the senior-dev card even told the senior dev to ask the senior dev. Identity and shared rules changed together, so an edit to one leaked into the other.

## Decision
`packages/core/roles/common.md` holds the rules every role shares; `<role>.md` holds identity, responsibilities, role rules, workflow and output. `readRoleCard()` composes role then common and resolves each part independently: an override file in the roles directory wins even when empty, otherwise the committed part is used, and an unknown role falls back to `You are the <role>.`. Cards name the exact MCP tools, describe the developer/tester/report loop, and define a per-role output contract. A done developer task is committed, pushed and proposed as a PR when a host tool supports it; no agent merges. Cards defer to the layout a project already uses rather than hardcoding a decision path.

## Alternatives considered
Keeping four self-contained cards duplicated the shared rules and let them drift. One file with per-role branches made an edit touch unrelated roles. Reading the stack and repository layout at runtime added code and failure modes for context the task section already carries.

## Consequences
A shared-rule change is one edit in `common.md`. A role override no longer replaces the shared rules unless `common.md` is also overridden. Tests must check the composed card and each resolution path, and the sidecar build must ship `common.md`. The committed parts live in `packages/core/roles/` and are found beside `src/` in a checkout and beside `daemon.mjs` in the sidecar bundle.
