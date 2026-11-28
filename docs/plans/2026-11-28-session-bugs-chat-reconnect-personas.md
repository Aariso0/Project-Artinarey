# Session bugs: MCP reconnect, personas, Chat, role cards and shortcuts

Date: 2026-11-28. Branch: `session-bugs`. Status: implemented and verified on `session-bugs`; this plan is the current record for the shipped changes.

## Spec

Six reported problems in the released app, verified against code and docs:

1. Reopening the AppImage does not restore the OpenCode MCP connection, automatically or by hand. The bundled-sidecar hook runs only when the daemon starts, stops at a matching version marker, and silently skips an invalid global config (`packages/daemon/src/opencode-autoconnect.ts:32-61`, `sidecar.ts:29-39`). An already-running daemon is reused, so the hook never runs (`apps/gui/src-tauri/src/lib.rs:348-390`). The CLI `connect opencode` writes only the project-local file (`packages/cli/src/index.ts:384-397`). There is no app action for reconnect.
2. There is no way to create a persona. `createPersona()` exists in core (`packages/core/src/identity.ts:229-252`) and is reachable only through `claim_persona(new_role=...)`; the GUI Personas panel is read-only (`apps/gui/src/components.tsx:78-100`) and `artinarey persona new` is missing even though `plan.md:525` promises it.
3. Chat is the wrong shape. `gui.chat` defaults the recipient to `senior-dev` and falls back to durable mail when no session exists (`packages/daemon/src/gui.ts:569-620`), which produces `MAIL_REJECTED unknown recipient: senior-dev` when that role is not registered. The user wants Chat to talk to a chosen persona, to offer a Yes/No create-persona dialog when the chosen persona does not exist, and to leave persona-to-persona mail independent of the user.
4. Persona system prompts are needed for senior dev, developer, researcher and tester. Today role text comes only from `ARTINAREY_ROLES_DIR` or the user config directory, and a missing file degrades to `You are the <role>.` (`packages/core/src/session.ts:271-297`). The old "no committed role files" decision is reversed.
5. There are no app-defined keyboard shortcuts anywhere in the GUI.
6. Every fix must be verified, including a real chat in a temporary folder, then committed; a failed check repeats the fix/verify cycle.

### Decisions from the user

| ID | Decision |
|---|---|
| D1 | Chat with no live session starts a new session for the chosen persona. It is not a mail fallback. Persona-to-persona mail stays independent of the user. |
| D2 | The new session gets the gist of what that persona was doing from a live `todo.md` in the persona's store directory. The working agent maintains it. Before taking major tasks the agent checks for new mail. |
| D3 | The gist lives in a new `<store>/personas/<id>/todo.md`, written through a daemon tool, and is injected into every new session's first prompt. |
| D4 | Committed default role cards plus the existing `ARTINAREY_ROLES_DIR` / user-config override. This supersedes the non-goal at `docs/designs/2026-11-24-m6-read-only-window-design.md:31` and the note at `plan.md:708`. |
| D5 | A Chat-started session uses the persona's home worktree, with the existing worktree lock and home-worktree rules. |
| D6 | A Chat-started session gets a worktree-wide lease so it can edit files there. |
| D7 | Shortcuts: Ctrl+Tab next tab, Ctrl+Shift+Tab previous tab, Ctrl+1..9 jump to tab, Ctrl+K focus Chat input, Ctrl+Enter send Chat message, Ctrl+Shift+R reconnect MCP. Document all of them in README.md. |
| D8 | Reconnect works automatically on every bundled daemon start (not only first launch), including retry after invalid config is repaired; manually through an app action and `artinarey connect opencode --global`. |
| D9 | Persona creation is available in the GUI Personas tab, in the Chat "persona does not exist" dialog, and as `artinarey persona new <role> [name]`. |

## Global Constraints

- Stay on the existing `session-bugs` branch; do not merge, push, or open a PR. Never commit the `.superpowers/` scratch workspace.
- Commit in bite-sized pieces: one fix or one cohesive file group per commit, with a short conventional subject. No single commit may contain the whole task's unrelated changes.
- Node/TypeScript/pnpm workspaces, Tauri 2, React. No new runtime dependencies. Dependency versions and the GPL-3.0/NOTICE state stay unchanged.
- The daemon remains the sole writer of the project store. Agents act only through MCP tools; the webview holds no token and reaches the daemon only through `invoke('daemon_call', ...)` with the native allowlist.
- Typed errors, never empty results, for unknown personas, invalid config, occupied worktrees and rejected mail. Do not weaken the lease, approval, spawn-cap or one-active-persona rules.
- Surgical changes: touch only files listed in a task. No opportunistic refactors, no unrelated comment/format changes.
- Tests must assert real behavior. Run focused tests while implementing and the full documented gates once before the final commit (`docs/running-and-testing.md:106-123`).
- Public docs, code, tests and commit messages describe the product in plain project words. No private agent-memory tooling, no `.superpowers/` paths.

## Task 1: Reconnect OpenCode MCP automatically and manually

Files: `packages/core/src/opencode.ts`, `packages/daemon/src/opencode-autoconnect.ts`, `packages/daemon/src/sidecar.ts`, `packages/daemon/src/gui.ts`, `packages/cli/src/index.ts`, `apps/gui/src/api.ts`, `apps/gui/src/App.tsx`, `apps/gui/src-tauri/src/lib.rs`, plus focused `*.test.ts` / Rust test updates.

Requirements:

1. `autoConnectOpencode` retries on **every** bundled daemon launch. The marker is a cache, not a gate: before returning `already_current`, verify the target config still contains the Artinarey server and allow rules; if it was removed or replaced, merge again.
2. An invalid global config returns a typed `invalid_config` with the exact file path; the daemon writes a visible stderr warning and still starts. Never overwrite the invalid file. Repair is the user's step, followed by a retry.
3. `artinarey connect opencode --global` writes the global config using the same core merge helper as the project-local command, prints the file path and a status, and reports a typed error on invalid JSON. Project-local behavior of plain `connect opencode` is unchanged.
4. `gui.reconnectOpencode` daemon method returns `{ status: 'connected' | 'skipped', reason?, file? }` and never throws for a skipped connection; add it to `ALLOWED_GUI_METHODS` and `GuiApi`. Add a visible **Reconnect MCP** button in the app (header or settings) that shows the returned status/file or a typed error.
5. The Ctrl+Shift+R key binding is added in Task 5; Task 1 only exposes the callable action.
6. Tests: retry when config lost, retry after version change, invalid config is reported and untouched, marker not written on failure, global CLI command, GUI method allowlist.

## Task 2: Committed default role cards with runtime override

Files: new default role-card files under `packages/core/roles/`, `packages/core/src/session.ts`, `packages/daemon/src/index.ts`, `.github/scripts/build-daemon-sidecar.cjs`, plus tests.

Requirements:

1. Add `senior-dev.md`, `developer.md`, `researcher.md`, `tester.md` under `packages/core/roles/`. Each is a short identity/system prompt derived from README.md:147-153 and plan.md:308-322: who the role is, what it may and may not do, that it checks new mail before major tasks, that it maintains its todo note, and that the user merges by hand.
2. `readRoleCard(rolesDir, role)` first reads `<rolesDir>/<role>.md`; if missing, reads the committed default. An override that exists wins, including an empty override file (explicitly no extra instructions).
3. The sidecar build copies `packages/core/roles/` into the bundled daemon resources so releases carry the defaults. Source-checkout tests may point `ARTINAREY_ROLES_DIR` at `packages/core/roles`.
4. `buildFirstPrompt` still puts the role card first and keeps the existing check_in, lease and inbox rules. No behavior changes beyond card resolution in this task.
5. Tests: default used when no override, override wins, empty override wins, unknown role falls back to the existing `You are the <role>.` string.

## Task 3: Create personas from the CLI and the app

Files: `packages/cli/src/index.ts`, `packages/daemon/src/gui.ts`, `apps/gui/src/api.ts`, `apps/gui/src/components.tsx`, `apps/gui/src/App.tsx`, `apps/gui/src-tauri/src/lib.rs`, tests.

Requirements:

1. `artinarey persona new <role> [name]` uses the current project marker and `createPersona()`. Print the new persona id. Reject a role that already exists in the project with a typed, readable error; enforce the one-senior-dev-per-project rule.
2. `gui.createPersona(projectId, role, name?)` calls the same core creator, returns the new persona id, and is added to the native allowlist and `GuiApi`. Duplicate role is a typed `INVALID_INPUT` error shown in the UI; no silent empty result.
3. Personas panel gets a **New persona** control: role chooser (senior-dev, developer, researcher, tester) and optional name; success refreshes the snapshot.
4. Chat gets a persona selector built from current personas plus standard roles not yet present. When the selected role has no persona, show a Yes/No dialog asking to create it; Yes calls `gui.createPersona` and proceeds, No cancels without writing anything.
5. Tests: CLI creation and duplicate, GUI method, dialog Yes/No behavior with a fake API.

## Task 4: Chat talks to a persona and starts a session with a live todo gist

Files: `packages/core/src/session.ts`, new `packages/core/src/persona-todo.ts` (or existing core file if a better home exists), `packages/daemon/src/tools.ts`, `packages/daemon/src/gui.ts`, `packages/daemon/src/sessions.ts`, `apps/gui/src/api.ts`, `apps/gui/src/components.tsx`, `apps/gui/src/App.tsx`, `apps/gui/src-tauri/src/lib.rs`, `packages/core/src/opencode.ts`, `packages/shim/src/tools.ts`, tests.

Requirements:

1. Add `<store>/personas/<id>/todo.md` with an atomic write helper and an MCP tool `update_todo` whose `from` is derived from the worktree binding. Require a non-empty body, cap it at 8 KB, apply the existing secret tripwire, and audit the update. The file is the agent's live note: what it is doing, what is done, what is planned next, and "check new mail before major tasks".
2. `buildFirstPrompt` gains a todo section placed after the role card: `## Persona todo` with the todo text (or a short "no note yet" line). Keep role card, handoff, task, lease, check_in and inbox rules.
3. `gui.chat` takes a required persona role. No recipient default, no user mail, no cc to senior dev, no mail fallback. If the persona has a running session, deliver the message to that session. Otherwise start a new session for that persona in its home worktree, create a worktree-wide task with scope `['**/*']`, put the user's message in the first prompt alongside the role card and todo gist, and report the session id. Reply shape: `{ id, text, queued: false, copiedTo: null, sessionId }`.
4. The session launch reuses the existing supervisor launch, capacity, binding, lock and audit checks. Add a user-authorized entry point that does not require a senior-dev caller; it must still refuse an occupied worktree, a live session for the same persona, and a cap overrun without approval. Do not add a second session implementation.
5. GUI Chat passes the selected persona role and never invents `senior-dev`. Existing Chat reply labels must say "sent to session" / "started session", never "queued as mail".
6. Tests: no mail file is created by Chat; live session path; fresh session path with todo in first prompt; `update_todo` validation; worktree-wide lease covers repo-relative files; occupied worktree is a typed error.

## Task 5: Keyboard shortcuts

Files: `apps/gui/src/App.tsx`, `apps/gui/src/ui.tsx`, `apps/gui/src/components.tsx`, `apps/gui/src/shortcuts.ts` (new), `apps/gui/src/shortcuts.test.ts` (new), `README.md`.

Requirements:

1. Ctrl+Tab / Ctrl+Shift+Tab cycle the workspace tabs (tasks, sessions, premerge, audit); Ctrl+1..9 jump to a tab by position. Handle them on the window with `preventDefault()` so the browser does not switch tabs, and remove the listener on unmount.
2. Ctrl+K focuses the Chat input from anywhere; Ctrl+Enter in the Chat input sends the message. Keep normal Enter behavior for newline-free single-line input as today.
3. Ctrl+Shift+R calls the reconnect action from Task 1 and shows its result in the existing error/notice UI.
4. Ignore shortcuts while a modal dialog is open, except Ctrl+Shift+R. Do not add a Ctrl+N shortcut.
5. Add a `Keyboard shortcuts` section to README.md listing all nine bindings from D7 with one-line descriptions. Keep the rest of README unchanged.
6. Tests: a pure key-match helper and its tests; GUI test for the Chat input focus/send binding if the component structure allows it.

## Task 6: Verification, documentation and commit

Files: `README.md`, `plan.md`, `docs/running-and-testing.md`, `docs/plans/2026-11-25-opencode-first-run-connect.md` (status note only), plus any test fixes found.

Requirements:

1. Remove the stale Chat mail-fallback text at README.md:230 and update plan.md:555 plus the two superseded role-card notes. Document the new Chat, persona creation, reconnect command and shortcuts in plain product words.
2. Run every gate in `docs/running-and-testing.md:106-123` from the repo root. Record the exact command and result for each. If any fails, fix the cause, re-run the failing gate and repeat until all are green.
3. Smoke test in a temporary folder under `/tmp/opencode` (create with `mktemp -d`, never inside the repo):
   - headless: register a fresh git project, create a persona, send a Chat message to it, verify a running session and a persisted `todo.md`, and verify no user mail file was written;
   - GUI: launch the window under Xvfb, open Chat, send a message, and confirm the reply and persona state.
   Delete the temporary folder after success. If a check fails, fix and repeat the whole cycle.
4. Run the privacy leak check. Stage only product files: never stage `.superpowers/` or any scratch artifact. Keep commits bite-sized (one fix or cohesive file group each, short conventional subjects). Do not push or open a PR.
5. Report the final gate results, the smoke-test evidence, the commit ids, and ask the user for follow-up.
