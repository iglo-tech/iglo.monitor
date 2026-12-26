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

`scripts/verify` also runs `bun run typecheck:effect`, which reports Effect mistakes that
compile. See [the Effect house style](effect.md#checks).

## Updating the baseline

[The baseline](../scripts/typecheck/baseline.txt) records one sorted line per
file with debt. Each line contains its repository path, strict diagnostic count,
and an optional `nocheck` marker. Files with neither kind of debt are omitted.
A reduction in one file cannot offset an increase in another.

After fixing errors or removing a directive, run:

```sh
bun run typecheck:ratchet --update
```

Commit the resulting baseline with the fix. Verification is read-only. The
committed snapshot and common ancestor with `origin/main` set the ceilings.
The first parent also applies on main and while the common ancestor predates
the ratchet. Another branch reducing its baseline on main does not change your
branch's ceilings until you integrate that change.

On main, the push's starting commit also serves as a ceiling when GitHub
supplies a nonzero SHA. Fetch that commit if it is missing. Increases still
fail. If fixes already on main give a lower count than the committed row,
verification warns. A branch cut from main inherits that warning for rows that
match the fork point and whose source files it has not changed.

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

## Reverting a change that reduced debt

Use `git revert` and add a row to
[revert-allowances.txt](../scripts/typecheck/revert-allowances.txt) for each path
whose debt the revert restores. Each row is the full SHA of the reverted commit,
a tab, and the repository-relative path. Review the allowance with the revert
and regenerate the baseline with `bun run typecheck:ratchet --update`.

An allowance requires the reverted commit to be on the first-parent history of
`origin/main` (for a merged pull request, its merge commit), to be in the
branch's history, and to have lowered debt on that path. The file contents and measured debt must
exactly match the state before that commit. Keep the reverted file
byte-identical until the revert lands. Remove its allowance row before fixing
the restored debt.

An allowance can raise a historical ceiling only when the reverted commit is
already in that ceiling's history and the ceiling does not record the
allowance. Strict directories continue to require zero debt.

## Locking rewritten code

When a directory rewrite lands, add its repository-relative path without a
trailing slash to [strict-directories.txt](../scripts/typecheck/strict-directories.txt),
one path per line. The ratchet requires zero strict diagnostics and zero
`@ts-nocheck` directives for that directory and its descendants. Remove their
baseline entries with the update command. For a rewritten source directory,
add its measured line and function coverage floors to
[coverage-floors.json](../scripts/test/coverage-floors.json) and verify them with
`bun run test:coverage`.

The same list selects the [Effect lint rules](lint.md#guardrails).

A line names a file or a directory:

- List a **directory** when everything in it is rewritten. New files there are strict from the start.
- List a **file** when its directory still holds legacy code, as in `src/server`.
  Replace the file lines with the directory when the last legacy file is gone.

A line uses only letters, digits, `.`, `_`, `-`, and `/`. A file line has no coverage floor; add the floor with the
directory line.

A line cannot be removed while its path exists, unless a parent directory replaces it. When a listed file, or a file
in a listed directory, is renamed out of the listed paths, list its new path in the same change. A deleted path only
needs its line removed. Git sees a rename that also changes most of the file as a deletion and a new file, so list the
new file yourself. A revert allowance that the ratchet accepts for a path also allows removing its line.

At the Stage F exit gate (#120), clear the remaining debt of the `.ts` files and
set `strict: true` in the shared `tsconfig.json` so both Bun projects enforce
strict mode directly. Keep the suppression check in the gate. The ratchet stays
for `.vue` files, whose existing errors are not part of the gate, until #632 has
cleared them.
