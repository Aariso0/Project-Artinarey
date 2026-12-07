# 0004: Worktree and project actions

- Status: accepted
- Date: 2026-12-01

## Context
Artinarey had one worktree removal that always deleted the folder and no project removal actions. The user wants a mild action that unregisters from Artinarey and a destructive action that deletes folders.

## Decision
Worktree `remove` unregisters only: it clears the registry row, sessions and marker while leaving the folder and Git worktree intact. Worktree `delete` keeps the existing folder-deleting behavior. Project `remove` unregisters only and leaves the repository, worktrees and store. Project `delete` removes the repository root, registered worktree folders and Artinarey store, after checking that the repository root still matches the registered common directory and is not a filesystem root or home directory. Before the first deletion it also checks every external worktree folder that still exists: a folder whose marker names another project, or a folder with no marker, is refused so a replacement repository at a stale path is never deleted. A retry after the repository root is already gone skips that check and finishes removing the worktrees, store and registration. Destructive GUI actions require confirmation.

## Alternatives considered
Keeping one worktree action would force every unregistration to delete user files. Deleting only Artinarey's store on project delete would leave the repository behind, which is not what the user chose.

## Consequences
CLI and GUI commands must expose all four actions with distinct labels. A worktree unregistration leaves a normal Git worktree that can be adopted again. A project deletion is irreversible and must stop running sessions first. When a running session's interrupt cannot be confirmed, the removal aborts and keeps the binding and registration so nothing is detached from a session that may still execute. A removal also cancels a launch that has reserved capacity but has not sent its first prompt, so no session is recorded into a folder that is being deleted. A Chat task whose settlement failed keeps its marker and shared-file claim if its project is unregistered before the retry succeeds; the retry stops quietly instead of resolving the missing store, and every settlement retry handles its own rejection.
