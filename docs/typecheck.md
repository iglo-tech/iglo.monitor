# Stage F typechecking

`bun run typecheck` checks both TypeScript projects with Bun. The pre-commit hook
runs that command. `scripts/verify` also runs `bun run typecheck:ratchet` with
strict mode enabled on both projects. The ratchet counts duplicate Bun
diagnostics from the two projects once.

Bun's plain TypeScript projects do not check Vue single-file components.
The ratchet runs `vue-tsc` 3.4.1 through Bun against `tsconfig-vue.json` and uses
its `.vue` diagnostics, including template expressions and JavaScript script
blocks. The two Bun projects remain the source of diagnostics for standalone
TypeScript. The Vue checker uses the existing TypeScript 6 dependency and needs
no Node executable. Revisit the native Vue content mapper when it is compatible
with the project's TypeScript dependency or when that dependency is upgraded.

## Updating the baseline

[The baseline](../scripts/typecheck/baseline.txt) records one sorted line per
file with debt. Each line contains its repository path, strict diagnostic count,
and an optional `nocheck` marker. Files with neither kind of debt are omitted.
A reduction in one file cannot offset an increase in another.

After fixing errors or removing a directive, run:

```sh
bun run typecheck:ratchet --update
```

Commit the resulting baseline with the fix. Verification is read-only and
fails on a stale baseline, naming the files to refresh. The checked-in
snapshots at `HEAD` and `origin/main` also act as ceilings when available.
Refresh `origin/main` and rebase if another branch has reduced the same debt.
If baseline lines conflict, keep the lower count where both sides reduced
it, carry forward directive removals, and rerun the update.

Removing a grandfathered `@ts-nocheck` may expose strict diagnostics in that
file. The update can record those diagnostics for that path when it drops the
marker. Subsequent changes ratchet from the exposed count. The regular
`bun run typecheck` still has to pass, and a directory registered as strict
has to clear both kinds of debt.

## Locking a rewritten directory

When a directory rewrite lands, add its repository-relative path without a
trailing slash to [strict-directories.txt](../scripts/typecheck/strict-directories.txt),
one path per line. The ratchet requires zero strict diagnostics and zero
`@ts-nocheck` directives for that directory and its descendants. Remove their
baseline entries with the update command.

At the Stage F exit gate (#120), clear the remaining TypeScript debt and
set `strict: true` in the shared `tsconfig.json` so both Bun projects enforce
strict mode directly. Keep the suppression check in the gate.
