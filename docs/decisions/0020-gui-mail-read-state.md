# 0020: The GUI shows the read state of one persona at a time

- Status: accepted
- Date: 2026-12-03

## Context
The GUI snapshot guard forbade every field that looked like read state, because the window used to show only the user's own view of a project. Decision 0016 now lets the user mark mail read or unread, which needs the state to be visible, and a project can hold several personas whose read states differ.

## Decision
The mail list carries one boolean per row: the read state of the persona the list is filtered by. The window picks that persona (the user by default, or the selected recipient) and sends it with every read, unread and toggle action. The guard still forbids the raw read journal, the read timestamps and the other personas' states, so the window never exposes a persona's inbox to another persona.

## Alternatives considered
Showing a read state per persona per mail was rejected because the row would carry the whole project's inbox. Hiding the state and letting the user act blind was rejected because a toggle without a visible state cannot be trusted. Storing the user's read state in the window was rejected because the daemon owns the store.

## Consequences
`gui.mail` gains `read`, `fromId`, `toIds` and `ccIds`. The snapshot guard in the daemon tests allows the `read` boolean and still rejects the other read-state keys.
