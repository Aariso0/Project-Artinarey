# 0027: The native allowlist is checked against the frontend API

- Status: accepted
- Date: 2026-12-08

## Context
The Tauri shell refuses every `gui.` method that is not listed in `ALLOWED_GUI_METHODS`. The list is maintained by hand, so a method added to `apps/gui/src/api.ts` can ship while the native bridge still rejects it. That happened to the mail, queue, wake, agent, lock and rename methods.

## Decision
Every frontend method must be present in `ALLOWED_GUI_METHODS`. A Rust unit test scans `apps/gui/src/api.ts` with `include_str!`, collects each `get('<name>')` and `get<T>('<name>')` call, and asserts that `validate_gui_method` accepts `gui.<name>`. The test also asserts that the scan found at least the expected number of methods, so a change to the call shape cannot silently produce an empty scan.

## Alternatives considered
Generating the Rust list from the TypeScript source at build time was rejected because it moves the trust boundary into the build script and hides the list from review. Exposing the daemon method table directly was rejected because the native layer is the only place that decides which webview methods cross the bridge.

## Consequences
Adding a frontend method without adding it to the native list fails `cargo test`. The scanner depends on the `get(...)` call shape in `api.ts`; changing that helper requires updating the scanner and the minimum-count assertion in the same change.
