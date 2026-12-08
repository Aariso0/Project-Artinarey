# 0002: Role card rules

- Status: superseded by 0022
- Date: 2026-12-01

## Context
Role cards are the committed system prompts assembled into an agent's first prompt. Without shared rules, agents may write comments directly into code, invent undocumented decisions, or act on confusion without asking for a judgment.

## Decision
Every role card must tell the agent to treat `docs/` as the source of truth, write no inline comments in code, put explanations in `docs/`, ask the senior dev by mail or another active persona when confused or when a universal decision is needed, and call `check_in` with current branch and work context before starting and whenever the work changes.

## Alternatives considered
Putting the rules only in the user's Chat message would not reach sessions started by tools. Encoding the rules in code would mix instructions with runtime behavior and would not be visible in the committed prompt files.

## Consequences
Role card tests must check these rules in all four committed cards. An override file remains authoritative for a role, so an override that omits these rules must be fixed by the user or senior dev.
