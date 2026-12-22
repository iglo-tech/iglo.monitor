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

Commit the resulting baseline with the fix. On a branch, verification is
read-only and fails on a stale baseline, naming the files to refresh. The
committed snapshot and the branch's common ancestor with `origin/main` set the
ceilings. Another branch reducing its baseline on main does not change your
branch's ceilings until you integrate that change.

On main, the first parent and the push's starting commit (when available in CI)
also serve as ceilings. Increases still fail. If two fixes already on main give
a count below the committed line, verification warns and a later update can
record the lower count.

If baseline rows conflict, resolve source conflicts first and run this command
to regenerate and stage the baseline. The update reads the committed ceilings
and can replace a baseline with conflict markers.

```sh
bun run typecheck:ratchet --update && git add scripts/typecheck/baseline.txt
```

Debt is attached to its path. Clear a file's strict errors and remove its
directive before moving it. A move of a file that still has debt fails at its
new path.

Every tracked or new TypeScript source must appear in one of the Bun projects.
Use TypeScript for new files in `src/`. The
[JavaScript allowlist](../scripts/typecheck/allowed-src-js.txt) is empty.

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
