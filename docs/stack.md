# Stack

## Runtime and tooling

- Node.js: v26.13.1 (`node --version`).
- pnpm: 10.34.9 (`pnpm --version` and `package.json` `packageManager`).
- TypeScript: `~6.0.3` (`package.json`).
- tsx: `^4.23.15` (`package.json`).
- ESLint: `^10.15.0` (`package.json`).
- typescript-eslint: `^8.74.0` (`package.json`).
- esbuild: `0.28.2` (`package.json`).
- @tauri-apps/cli: `2.12.6` (`package.json`).

## Languages and surfaces

- TypeScript for core, daemon, CLI and React GUI source.
- Rust for the Tauri shell (`apps/gui/src-tauri/Cargo.toml`).
- `node:test` is the test runner used by the root `test` script.

## Core and daemon dependencies

- better-sqlite3: `13.2.0` (`packages/core/package.json`, `packages/daemon/package.json`).
- picomatch: `^4.0.7` (`packages/core/package.json`).
- ulid: `^3.0.2` (`packages/core/package.json`).
- zod: `4.6.7` (`packages/daemon/package.json`).
- eventsource-parser: `4.1.3` (`packages/daemon/package.json`).

## GUI dependencies

- React: `19.3.1` (`apps/gui/package.json`).
- React DOM: `19.3.1` (`apps/gui/package.json`).
- @types/react: `19.3.3` (`package.json`).
- @types/react-dom: `19.3.0` (`package.json`).
- @types/node: `^26.6.11` (`package.json`).
- @types/better-sqlite3: `^9.6.0` (`package.json`).
- tauri: `=2.12.7` (`apps/gui/src-tauri/Cargo.toml`).
- tauri-build: `=2.7.6` (`apps/gui/src-tauri/Cargo.toml`).
- serde: `1` (`apps/gui/src-tauri/Cargo.toml`).
- serde_json: `1` (`apps/gui/src-tauri/Cargo.toml`).
