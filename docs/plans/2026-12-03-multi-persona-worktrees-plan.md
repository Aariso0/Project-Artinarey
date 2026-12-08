# Multi-persona worktrees, mail loops and the worktree lock — plan

Date: 2026-12-03. Branch: `common-pool`. Status: implementation started.
Design: `docs/designs/2026-12-03-multi-persona-worktrees-design.md`.

## Global constraints

- One active session tree per worktree; the daemon is the sole writer of store and registry.
- No inline comments in code; explanations belong in `docs/`.
- Byte-sized conventional commits; tests with every behavior change.
- Focused tests while implementing; the full gates from `docs/running-and-testing.md` before the final commit.
- The public PR never mentions private agent tooling, personas-as-a-workflow files, mailboxes or agent workflow notes.
- Existing behavior stays unless a decision below changes it. Unknown input returns a typed error, never an empty result.

## Task 1: Mail identity, names and permissions (core)

Files: `packages/core/src/mail.ts`, `packages/core/src/index-builder.ts`, `packages/core/src/registry.ts`, `packages/core/src/identity.ts`, `packages/core/src/persona-store.ts`, `packages/daemon/src/tools.ts`, plus tests.

Requirements:

1. `MailInput` and `MailRecord` gain `from_id`, `to_ids`, `cc_ids`. The existing `from`/`to`/`cc` stay as display names; new mail always writes both.
2. `sendMail` validates ids against the project's personas. Names are derived from the ids at send time and stored for display only.
3. Permission: the recipient's home worktree equals the sender's worktree, or the recipient's role is `senior-dev`. `senior-dev` may mail anyone. Unknown ids are accepted and marked pending user creation instead of rejected.
4. `UNIQUE(project_id, name)` in the registry, with a migration for existing rows. Creating or renaming a persona to a taken name returns `INVALID_INPUT`.
5. `addressedTo` matches `to_ids`/`cc_ids` and falls back to the legacy role/name fields for old mail. `readIds` keys by persona id and falls back to the legacy role key.
6. `receiptExists` matches `from_id` and falls back to the legacy `from` role.
7. The mail index carries ids. `gui.mail` keeps returning display names and ids.
8. Tests: id round-trip and frontmatter shape; same-worktree permitted; cross-worktree refused; `senior-dev` permitted both ways; unknown id accepted; duplicate name refused; legacy mail still readable and counted; receipts still deduplicated.

## Task 2: Read-only todo tool

Files: `packages/shim/src/tools.ts`, `packages/core/src/opencode.ts`, `packages/daemon/src/tools.ts`, role cards under `packages/core/roles/`, tests.

Requirements:

1. Add `todo` (read) to the MCP tool list and the permission allowlist; it returns the persona todo, or an empty note.
2. The wake and first prompts say "call `todo` to read your note" instead of injecting the todo body.
3. Every role card gains the structured mail rule and the necessity rule from the design.
4. Tests: tool registered and allowed; read returns the stored note; existing `update_todo` unchanged.

## Task 3: Wake rules, session reuse and pending boot list

Files: `packages/daemon/src/sessions.ts`, `packages/daemon/src/gui.ts`, `packages/daemon/src/tools.ts`, `packages/core/src/session.ts`, `apps/gui/src/api.ts`, tests.

Requirements:

1. Only `task`, `question` and `blocker` wake; `cc` recipients wake. Silent kinds never start or prompt a session.
2. An idle session gets the short push prompt; a busy session is not prompted.
3. Reuse the persona's session in that worktree when `started_at` is less than 24 hours old; otherwise start a new session. The user can force a new session.
4. The wake creates a whole-worktree task and claims the shared files, like Chat.
5. `gui.pendingWakes` returns the wake-eligible unread mail per persona; no session is started automatically at boot.
6. `gui.startPendingWake` starts one selected persona, honoring the master lock and queue.
7. Tests: each kind wakes or stays silent; `cc` wakes; busy is not prompted; 24-hour boundary; forced new session; pending list and explicit start; no boot side effect.

## Task 4: Worktree lock, master lock and queue

Files: `packages/opencode-plugin/src/index.ts`, `packages/daemon/src/sessions.ts`, `packages/daemon/src/opencode.ts`, `packages/daemon/src/gui.ts`, `packages/core/src/registry.ts`, tests.

Requirements:

1. The plugin registers `experimental.idle`, reports `{ marker, sessionId, background }` to the daemon, and treats an empty `background` as idle. Probe the hook at setup; missing support reports `unavailable` once.
2. The daemon keeps one lock per worktree with holder, state (`locked`, `queued`, `master`), and an ordered queue. A queued persona is interrupted and resumed when the worktree frees.
3. Starting or handing over a session marks the lock before the prompt is sent; a failed launch releases it.
4. Idle releases the lock; the fallback status poll releases it after an interrupt or when the hook is unavailable.
5. Master lock is persisted per worktree. It blocks newcomers, including user New session, and does not interrupt the holder.
6. `stopSession` keeps the session record reusable (interrupt), and a new hard-stop path serves worktree deletion.
7. `gui.masterLock`, `gui.queue`, `gui.queueMove` and `gui.queueCancel` expose and adjust the queue.
8. Tests: idle hook releases; background work keeps the lock; fallback releases after interrupt; master lock blocks newcomers; queue FIFO; user jump; cancel; failed launch releases; hard stop still frees deletion.

## Task 5: GUI agents tab, mail actions and shortcuts

Files: `apps/gui/src/App.tsx`, `apps/gui/src/api.ts`, `apps/gui/src/components.tsx`, `apps/gui/src/shortcuts.ts`, `apps/gui/src/styles.css`, `apps/gui/src/gui.test.ts`, `apps/gui/src/shortcuts.test.ts`.

Requirements:

1. `Ctrl+5` opens the new Agents tab; the tab lists name, role, project, home and current worktree, session state, queue position and todo, with Stop, Restart, New session, Rename and Edit todo.
2. The mail list gains mark read/unread, delete and edit, each behind the confirmation copy that names the change.
3. `Ctrl+N` New session, `Ctrl+Shift+U` toggle read, `Ctrl+Shift+E` edit, `Ctrl+Shift+Backspace` delete; existing bindings keep working and are tested.
4. The queue is visible in the Agents tab and can be reordered, jumped and cancelled.
5. Tests: tab render and actions with a fake API; every new shortcut; existing shortcut regression; confirmation copy.

## Verification

1. Focused test files after each task.
2. `pnpm typecheck`, `pnpm test`, `pnpm lint`, `pnpm test:ci`, `pnpm build`, `pnpm build:gui`, `pnpm test:gui`.
3. A manual probe: two personas homed in one worktree, developer mails tester, tester wakes, review returns, developer wakes, only one session tree runs at a time.
4. Privacy check before pushing.
