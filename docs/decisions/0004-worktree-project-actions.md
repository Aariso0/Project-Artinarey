# 0004: Worktree and project actions

- Status: accepted
- Date: 2026-12-01

## Context
Artinarey had one worktree removal that always deleted the folder and no project removal actions. The user wants a mild action that unregisters from Artinarey and a destructive action that deletes folders.

## Decision
Worktree `remove` unregisters only: it clears the registry row, sessions and marker while leaving the folder and Git worktree intact. Worktree `delete` keeps the existing folder-deleting behavior. Project `remove` unregisters only and leaves the repository, worktrees and store. Project `delete` removes the repository root, registered worktree folders and Artinarey store, after checking that the repository root still matches the registered common directory and is not a filesystem root or home directory. Destructive GUI actions require confirmation.

## Alternatives considered
Keeping one worktree action would force every unregistration to delete user files. Deleting only Artinarey's store on project delete would leave the repository behind, which is not what the user chose.

## Consequences
CLI and GUI commands must expose all four actions with distinct labels. A worktree unregistration leaves a normal Git worktree that can be adopted again. A project deletion is irreversible and must stop running sessions first.
