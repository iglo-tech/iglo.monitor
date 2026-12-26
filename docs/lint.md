# Lint

`bun run lint` runs oxlint, the Vue directive check, the suppression check, and stylelint. The pre-commit hook runs
them too, and `scripts/verify` runs them on the whole repository.

oxlint uses the [`@cloudflare/oxlint-config`](https://github.com/cloudflare/oxlint-config) preset from
[`oxlint.config.ts`](../oxlint.config.ts) (decision D17). Every finding is an error. `tsrs` supplies the type
information for the type-aware rules; it needs no Node executable when oxlint runs through `bun run`, as the scripts and hooks do. It is a lint backend only, and
`bun run typecheck` stays the typechecker. See [lint time](perf/lint-preset.md).

## Guardrails

[`scripts/lint/guardrails.ts`](../scripts/lint/guardrails.ts) holds the AGENTS.md conventions that the preset cannot
express. `oxlint.config.ts` decides where each applies, and
[`lint-guardrails.test.ts`](../test/backend-test/lint-guardrails.test.ts) seeds a violation of each.

| Rule                          | Rejects                                                                                                                                                  | Covers                                                                                               |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `iglo/no-relative-src-import` | A relative import that resolves into `src/`. JSON in the same directory, imported `with { type: "json" }`, is allowed.                                   | Everything. Outside `src/` there is no alias, so tests and scripts may import each other relatively. |
| `iglo/no-reexport`            | `export ... from`, and exporting an imported name again.                                                                                                 | Everything                                                                                           |
| `iglo/no-global-state`        | Module-level `let` and `var`, instances and empty collections kept by a module, mutable static class fields, and properties set on `globalThis`.         | `src/server` and `src/db`                                                                            |
| `iglo/no-raw-async`           | `async` functions, `new Promise`, `Promise.*`, `.then`, and top-level `await`. Callbacks passed to `Effect.tryPromise` and `Effect.promise` are allowed. | Rewritten directories                                                                                |
| `iglo/no-throw`               | Every `throw` outside an `Effect.try`, `Effect.tryPromise`, or `Effect.promise` callback.                                                                | Rewritten directories                                                                                |
| `iglo/no-process-env`         | `process.env`, `Bun.env`, and `import.meta.env`.                                                                                                         | Rewritten directories                                                                                |

A file or directory is rewritten when [`strict-directories.txt`](../scripts/typecheck/strict-directories.txt) lists it.
That one line also holds it to strict types and no `@ts-nocheck` (see [typechecking](typecheck.md)). The last three
rules apply to its `src/server` and `src/db` part only, because the Vue frontend does not use Effect.

Anything lexically inside an `Effect.tryPromise` or `Effect.promise` callback is Promise code, so `iglo/no-raw-async`
and `iglo/no-throw` allow it. `iglo/no-throw` also allows an `Effect.try` callback, where a `bun:sqlite` transaction
rolls back by throwing.

`iglo/no-raw-async` and `iglo/no-throw` are off for the Promise edge of the notifications: `http-client.ts`,
`notification.ts` and `notification-provider-registry.ts`. Code that is not rewritten yet awaits them. They are off for
`sqlite-store.ts` too: the `Sqlite` service wraps it, and code that is not rewritten yet calls it.

`iglo/no-raw-async` is also off for `src/server/assets/push-examples/`: users copy these examples into their own project.

`iglo/no-process-env` has one file-wide exception: `oxlint.config.ts` turns it off for `src/server/runtime-flags.ts`. A
comment in `http-client.ts` allows its read of the proxy variables. [Effect
services](effect.md#config) lists every direct read of the environment with its reason.

A revert of a rewrite that restores no type debt cannot drop its strict-list line.

Global state that already existed carries an `oxlint-disable-next-line` comment with its reason.

These rules read syntax only. They miss state held in a closure or returned by a factory, and a constant object or
collection that code later changes. An array literal that holds instances, such as `[new Map()]`, passes unless `as const` or a read-only type claims that it is frozen. They do not read `<style>` blocks or `src` attributes in `.vue` files.

## What the lint does not cover

- Type-aware rules (the `no-unsafe-*` family, promise rules, `await-thenable`, and so on) do not run inside `.vue`
  files. Syntax rules such as `eqeqeq`, `no-explicit-any`, and `ban-ts-comment` do, in their script blocks.
  `vue-tsc` in `bun run typecheck:ratchet` typechecks them (see [typechecking](typecheck.md)).
- Type-aware rules read `tsconfig.json`, where `strict` is off, so they miss findings. For example,
  `no-floating-promises` reports 17 places without the baseline and 21 with `strict` on, such as
  `scripts/benchmark/startup-memory.ts:193`. Revisit this when #120 turns `strict` on.
- oxlint does not read Vue templates. [`scripts/lint/vue-directives.ts`](../scripts/lint/vue-directives.ts) rejects
  `@vue-ignore`, `@vue-skip`, and `@ts-ignore` anywhere in a `.vue` file.
- `@ts-nocheck` is allowed by lint. The [typecheck ratchet](typecheck.md) stops new ones.

## Rules that are off

Each has its reason beside it in `oxlint.config.ts`: `no-control-regex`, `react/rules-of-hooks`, and `no-console`
under `scripts/` and `test/`. `no-empty` accepts an empty `catch` block. The preset allows explicit `any` in test
files; this repository does not.

`typescript/no-unnecessary-type-assertion` is off until `strict` is on (#120). Type-aware lint reads the tsconfig, where
`strict` is still off, so it rejects assertions that the [strict ratchet](typecheck.md) requires.

## The baseline

[`scripts/lint/baseline.json`](../scripts/lint/baseline.json) lists, for each rule that had findings when the preset
landed, a `temporary` reason and the files where the rule is off. The rule stays on everywhere else, so new files get
the whole preset. A listed file gets no protection from that rule, including against new violations of it.

The list only shrinks:

1. Fix the findings. A module rewrite (#110–#119) leaves its files with no entry.
2. Run `bun run lint:baseline`. It removes every entry whose finding is gone, including entries for moved or deleted
   files, and never adds one.
3. Commit the result with the fix.

To see what the baseline hides:

```sh
IGLO_LINT_NO_BASELINE=1 bun run lint:js
```

[`scripts/lint/suppressions.ts`](../scripts/lint/suppressions.ts) enforces this. It fails when:

- the baseline has an entry that the fork point with `origin/main` lacks. On `main` it also compares with the previous
  commit and, in CI, with the tip before the push (`TYPECHECK_MAIN_BEFORE`). It fails when that history is missing.
  A commit from before the baseline existed sets no ceiling.
- a baseline entry has an empty reason.
- an `eslint-disable` or `oxlint-disable` comment has no reason after `--` in the same comment.

So do not add an entry to get a change through: fix
the finding, or, when a rule does not fit, turn it off in `oxlint.config.ts` with a reason. A moved file loses its
entries, so fix its findings in the same change, as for the typecheck ratchet. The same applies to a revert that brings
findings back, and to a preset upgrade that adds findings.
