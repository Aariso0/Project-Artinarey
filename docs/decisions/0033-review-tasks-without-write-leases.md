# 0033: Review tasks do not claim write leases

- Status: accepted
- Date: 2026-12-09

## Context

`assign_task` always checked the new scope against active leases and then claimed
shared files. A developer editing `src/a.ts` keeps that task active after setting
`ready_for_review`, because `ready_for_review` does not release a lease. The
senior dev could not assign the tester that same scope: `assign_task` failed with
`LEASE_OVERLAP`, so the review handoff in the role cards could not run.

## Decision

`assign_task` accepts `review: true`. A review task stores `review: true`, skips
`assertScopeAvailable`, and claims no shared files. Lease overlap ignores active
review tasks, and moving a review task out of `done` does not try to win a lease.
The tester reads the developer's scope without editing it; the role card already
forbids the tester from changing code or tests.

## Alternatives considered

- Releasing the developer's task lease on `ready_for_review`: rejected because the
  developer still owns the work and may receive fixes, and the lease is what stops
  a second writer from entering the same scope.
- Giving the tester a disjoint scope: rejected because a review must read the
  developer's files, and a narrower scope would not describe the work.
- A separate review tool: rejected because assignment, mail, and wake already run
  through `assign_task`, and a second path would duplicate them.

## Consequences

One scope can have an active write lease and any number of review tasks. A review
task cannot be used to reserve files; it is read-only by intent and by the tester
card. The shim schema exposes `review`, and callers that omit it keep the old
lease behaviour.
