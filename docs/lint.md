# Lint

`bun run lint` runs oxlint, the Vue directive check, and stylelint. The pre-commit hook runs the same three on staged
files, and `scripts/verify` runs them on the whole repository.

oxlint uses the [`@cloudflare/oxlint-config`](https://github.com/cloudflare/oxlint-config) preset from
[`oxlint.config.ts`](../oxlint.config.ts) (decision D17). Every finding is an error. `tsrs` supplies the type
information for the type-aware rules; it needs no Node executable. It is a lint backend only, and
`bun run typecheck` stays the typechecker. See [lint time](perf/lint-preset.md).

## What the lint does not cover

- Type-aware rules (the `no-unsafe-*` family, promise rules, `await-thenable`, and so on) do not run inside `.vue`
  files. Syntax rules such as `eqeqeq`, `no-explicit-any`, and `ban-ts-comment` do, in their script blocks.
  `vue-tsc` in `bun run typecheck:ratchet` typechecks them (see [typechecking](typecheck.md)).
- oxlint does not read Vue templates. [`scripts/lint/vue-directives.ts`](../scripts/lint/vue-directives.ts) rejects
  `@vue-ignore`, `@vue-skip`, and `@ts-ignore` anywhere in a `.vue` file.
- `@ts-nocheck` is allowed by lint. The [typecheck ratchet](typecheck.md) stops new ones.

## Rules that are off for good

Each has its reason beside it in `oxlint.config.ts`: `no-control-regex`, `react/rules-of-hooks`, and `no-console`
under `scripts/` and `test/`. `no-empty` accepts an empty `catch` block. The preset allows explicit `any` in test
files; this repository does not.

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

Do not add an entry by hand to get a change through. Fix the finding, or, when a rule does not fit, turn it off in
`oxlint.config.ts` with a reason. A moved file loses its entries, so fix its findings in the same change, as for the
typecheck ratchet.
