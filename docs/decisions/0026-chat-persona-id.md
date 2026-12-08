# 0026: Chat addresses a persona by id

- Status: accepted
- Date: 2026-12-06

## Context
Chat selected a persona by role and resolved that role to the first matching persona. Since several personas may share a role, the second developer with the same role could not receive messages, show its transcript, or start a new session.

## Decision
The selector carries the persona id as its value and the daemon resolves the Chat target by that id. The role and the persona name remain display metadata, and a duplicate role is labelled with the persona name so the two rows can be told apart. A role-only request is still accepted as a legacy fallback and resolves to the first persona with that role.

## Alternatives considered
Keeping role-only lookup was rejected because it silently routes every request to one of several personas with the same capability. Removing the role fallback entirely was rejected because existing CLI and test callers still address Chat by role.

## Consequences
The Chat selector, API and all three Chat handlers pass `personaId`. A request whose `personaId` does not belong to the loaded project returns `NOT_FOUND` even when the role matches, so an unregistered target cannot be reached through the fallback.
