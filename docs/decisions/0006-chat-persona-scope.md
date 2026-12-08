# 0006: Chat persona scope

- Status: accepted
- Date: 2026-12-02

## Context
The Chat persona selector had to show every persona registered in the current project. Standard role names without a registered persona were also listed, so the selector did not describe the project's actual agents.

## Decision
The selector lists the distinct roles of personas registered in the loaded project, whether they are running or idle. Unregistered standard roles are not offered from Chat; a persona must be created in the workspace first.

## Alternatives considered
Keeping the standard-role fallbacks would let a user create a persona from Chat, but it would present agents that do not exist in the project. Filtering by running sessions would hide idle personas that the user needs to contact.

## Consequences
Chat never sends to a persona outside the loaded project. A missing persona must be created through the workspace persona action before it can be selected in Chat.
