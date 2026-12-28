# AGENTS.md — expo-sqlite-icloud

An Expo module that keeps expo-sqlite tables the same on somebody's devices through their own iCloud. Hundred is the first app with it. Nothing here may know about any one app.

## Layout

- `src/store.ts` — all SQL: the triggers, what is waiting, and putting in what others did. `src/index.ts` — when to sync, and what to do when it goes wrong. `src/native.ts` — what the native half offers.
- `ios/` — CloudKit, and nothing that decides anything. `app.plugin.js` — the entitlements. `icloud.ckdb` — the schema, which stays as it is: rows travel as JSON in one encrypted field.
- `src/__tests__/` — devices with real SQLite (Node's) that share a pretend iCloud, in Vitest. The Swift is only checked by building an app with it.

## Rules

- What somebody has on their device is never deleted because iCloud went wrong. When in doubt keep it and send it again.
- No error, log or record name may have anything from a row in it.
- Apps already have data in this format: an older version has to be able to read what a newer one sends.
- A statement in a trigger can't rely on `OR REPLACE`: the app's own statement decides what happens on a conflict.
- Comments are concise and say why. Conventional Commits, short. `main` is released by semantic-release: merge a pull request.
- A test must be able to fail. Break the code once and watch the test catch it.

## Before pushing

`pnpm lint && pnpm typecheck && pnpm test && pnpm build`, and `uvx zizmor .github/workflows` when a workflow changed. `pnpm lint` is Biome, and `pnpm format` puts right what it can. **pnpm 12** only. Aikido safe-chain checks every package command: don't bypass it.

An app that can't reach this private repository carries a packed copy: `pnpm pack`, put the file in the app's `vendor/`, and `pnpm add ./vendor/<file>`.
