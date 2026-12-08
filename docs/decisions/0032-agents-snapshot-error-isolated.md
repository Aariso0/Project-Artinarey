# 0032: Isolate Agents snapshot failures from the workspace

- Status: accepted
- Date: 2026-12-09

## Context

The window loads its snapshot with one `Promise.all` over every daemon endpoint.
`gui.agents` reads each `persona.json`, so one invalid file rejects that request.
Because the Agents request shared the batch, its failure discarded the project
list and every other collection too, and the window could not finish loading.

## Decision

`loadSnapshots` starts `api.agents(projectId)` beside the core batch and converts
its rejection into an empty list plus an `agentsError` value in `Snapshots`. The
core results still publish. `AgentsView` shows `Agents unavailable` with the
daemon message while the queue and pending wakes keep rendering.

## Alternatives considered

- Retrying the Agents request with a backoff: rejected because the invalid file
  does not become readable by retrying, and the user still needs the workspace.
- Dropping the Agents endpoint from the snapshot and calling it only in the
  Agents tab: rejected because the tab badge and chat handlers need the roster
  before the tab opens.

## Consequences

A broken persona file degrades the Agents table only. The workspace, project
list, and other tabs keep working, and the error names the failing read. Every
`Snapshots` value must now carry `agentsError`, which is `null` on success.
