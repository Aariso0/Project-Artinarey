# 0017: Todo is readable through MCP and the Agents tab owns personas

- Status: accepted
- Date: 2026-12-03

## Context
The persona todo is injected into the first prompt and can only be written through `update_todo`. The user wants it readable through MCP, editable in the GUI, and wants one place that shows each persona's worktree, session and queue state without hunting through other tabs.

## Decision
Add a read-only `todo` MCP tool and point the wake and first prompts at it. The todo stays one file per persona; the user edits it in the GUI with a warning and last write wins. A new Agents tab lists name, role, project, home and current worktree, session state, queue position and todo, with Stop, Restart, New session, Rename and Edit todo. Mail actions stay on the mail list.

## Alternatives considered
Keeping the todo injected was rejected because a reused session has no first prompt to inject into. A separate per-agent notes store was rejected as duplication. Adding agent rows to the Sessions tab was rejected because it mixes runtime sessions with personas.

## Consequences
`todo` joins the MCP tool list and allowlist. A user save can be overwritten by the agent and vice versa; the warning says so. Shortcuts extend the existing set: `Ctrl+5` Agents, `Ctrl+N` New session, `Ctrl+Shift+U` toggle read, `Ctrl+Shift+E` edit, `Ctrl+Shift+Backspace` delete.
