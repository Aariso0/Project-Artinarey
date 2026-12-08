# 0024: The roster shows full ids

- Status: accepted
- Date: 2026-12-05

## Context
`check_in` and `inbox` list every persona in the project. The roster abbreviated both the persona id and the home worktree id to their first eight characters. A live loop showed the cost: a developer copied the abbreviated persona id from the roster into `send_mail`, the recipient never resolved, and the tester was never woken. It then copied the same abbreviation into `claim_persona` and could not reclaim its own persona. The full ids are what every tool accepts.

## Decision
The roster prints the full persona id and the full home worktree id. Names and roles stay in the same columns, so mail can still be addressed by name.

## Alternatives considered
Keeping the abbreviation and telling agents to use names was rejected because the id is the first token on the line and agents copied it. Accepting unique id prefixes everywhere was rejected because it adds ambiguity and a second lookup rule to every tool.

## Consequences
Roster lines are longer. A persona id copied from the roster works in `send_mail`, `claim_persona` and the other tools that take one. The focused `check_in` test asserts both full ids.
