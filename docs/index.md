# Decision index

Read this file before searching the rest of `docs/`.

| Decision | What it answers |
| --- | --- |
| [0001-docs-layout](decisions/0001-docs-layout.md) | Where decisions live and how to find them. |
| [0002-role-card-rules](decisions/0002-role-card-rules.md) | What every agent role card must tell the agent. Superseded by 0022. |
| [0003-mcp-branch-context](decisions/0003-mcp-branch-context.md) | What branch and focus context MCP exposes about each persona. |
| [0004-worktree-project-actions](decisions/0004-worktree-project-actions.md) | Which folders each worktree/project remove or delete action touches. |
| [0005-cli-destructive-confirmation](decisions/0005-cli-destructive-confirmation.md) | Which CLI actions require `--yes` before changing folders. |
| [0006-chat-persona-scope](decisions/0006-chat-persona-scope.md) | Which personas the Chat selector shows. |
| [0007-chat-thread-and-thinking](decisions/0007-chat-thread-and-thinking.md) | Where Chat replies and thinking state come from. |
| [0008-chat-new-session](decisions/0008-chat-new-session.md) | How a Chat session is restarted in the same worktree. |
| [0009-worktree-persona-detach](decisions/0009-worktree-persona-detach.md) | What happens to personas when a worktree is removed or deleted. |
| [0010-persona-name-and-mail-addressing](decisions/0010-persona-name-and-mail-addressing.md) | Why mail stores persona ids and names are display only. |
| [0011-mail-permission-scope](decisions/0011-mail-permission-scope.md) | Who a persona may mail: the same home worktree plus the senior dev. |
| [0012-mail-wake-kinds](decisions/0012-mail-wake-kinds.md) | Which mail kinds wake an agent and what the push prompt says. |
| [0013-wake-session-reuse](decisions/0013-wake-session-reuse.md) | When a wake reuses a session and when it starts a new one. |
| [0014-worktree-lock](decisions/0014-worktree-lock.md) | How the one-active-session lock and master lock work. |
| [0015-binding-and-queue](decisions/0015-binding-and-queue.md) | What the binding means now and how the wake queue works. |
| [0016-unknown-recipients-and-user-edits](decisions/0016-unknown-recipients-and-user-edits.md) | How mail to an unknown persona and user mail edits behave. |
| [0017-todo-tool-and-agents-tab](decisions/0017-todo-tool-and-agents-tab.md) | How agents read their todo and where personas are managed. |
| [0018-fallback-poll-reads-child-sessions](decisions/0018-fallback-poll-reads-child-sessions.md) | Why the idle poll also checks vendor child sessions. |
| [0019-several-personas-per-role](decisions/0019-several-personas-per-role.md) | Why projects may have several personas per role and names are unique. |
| [0020-gui-mail-read-state](decisions/0020-gui-mail-read-state.md) | Why the GUI mail list carries one read boolean per row. |
| [0021-stop-and-hard-stop](decisions/0021-stop-and-hard-stop.md) | Why stop is an interrupt and hard stop is for deletion. |
| [0022-composed-role-cards](decisions/0022-composed-role-cards.md) | How shared rules and role cards compose, and what each role must output. |
| [0023-my-mail-tab](decisions/0023-my-mail-tab.md) | Why My mail lists metadata but reads one body on demand. |
| [0024-roster-full-ids](decisions/0024-roster-full-ids.md) | Why the agent roster prints full persona and worktree ids. |
| [0025-persona-name-case-insensitive](decisions/0025-persona-name-case-insensitive.md) | Why `Dev` and `dev` are the same persona name in one project. |
| [0026-chat-persona-id](decisions/0026-chat-persona-id.md) | Why Chat selects a persona by id when roles repeat. |
