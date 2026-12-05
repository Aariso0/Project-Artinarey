# 0013: A wake reuses a session younger than one day

- Status: accepted
- Date: 2026-12-03

## Context
Mail can wake an idle persona that already has a session in the worktree. Always starting a fresh session loses the transcript and the reasoning behind the work; always reusing keeps a session alive indefinitely, with a growing context and an old lease.

## Decision
Reuse the persona's session in that worktree when the session was **created** less than 24 hours ago. Otherwise start a new session. The user can always force a new session from the GUI. A reused session keeps its transcript but receives a new whole-worktree task and shared-file claims.

## Alternatives considered
Measuring age from last activity was rejected by the user because a continuously used session would never reset. Always fresh loses context inside one review loop. Always reuse lets a stale session and a settled lease survive indefinitely.

## Consequences
The daemon compares `started_at` to the wall clock. A reused session must not inherit a completed lease. The 24-hour boundary is tested at creation, not at the last message.
