# AGENTS.md

## Repository Identity

The project is `iglo.monitor`; its canonical repository is https://github.com/iglo-tech/iglo.monitor and its default branch is `main`.

iglo.monitor is an independently maintained architectural rewrite derived from the Uptime Kuma v2.4.0 codebase. It is not an upstream-parity fork and is not intended to operate as a public open-source community project.

The repository is published "as is": no formal support process, no issue triage process, no release promise, and no community governance files.

## North Star

iglo.monitor is growing from an uptime monitor into one self-hosted place for **uptime, errors, and logs**, built for solo founders and very small teams, shipped as one binary with SQLite, and fully operable by AI agents through MCP. Read [docs/north-star.md](docs/north-star.md) for the principles, scale envelope, non-goals, and fixed architecture decisions. Work is tracked as GitHub issues, with one milestone per stage and dependencies set as GitHub "blocked by" links. [docs/roadmap.md](docs/roadmap.md) explains how to pick an issue and the default definition of done. If a task conflicts with the north star, raise it instead of choosing silently.

## Current Stack

- Backend: Bun 1.5 runtime, native ESM modules (`import`/`export`), and the HTTP and WebSocket server of Bun (`src/server/http-listener.ts`). The process runs through an Effect 4 `ManagedRuntime` (`src/server/app-runtime.ts`, `src/server/app-lifecycle.ts`); the modules that are not rewritten into Effect yet are listed in #118.
- Frontend: Vue 3, Vite, Bootstrap-based UI.
- Database layer: SQLite only through the Bun-native compatibility store; MariaDB/MySQL are not supported as application databases.
- Package manager today: Bun with `bun.lock`.
- Distribution today: one Linux executable produced by `bun run build`.
- Development today: `bun run dev` for source runs; `bun src/server/server.ts` for backend-only work. Without `NODE_ENV=development`, the server needs a built frontend in `dist/`: run `bun run build:frontend` first.
- Build output is never tracked: the SQLite template (`out/kuma.db`) and the compile entry that embeds it and `dist/` (`out/embedded-assets-entry.ts`) are generated into the ignored `out/` directory. A source run generates the template whenever it creates a new database, and the backend-test commands generate it for tests that read it directly; a direct `bun test <file>` does not. A source checkout with a read-only `out/` cannot create a new database.

## Target Direction

- Fix architecture and correctness before pursuing runtime novelty or upstream feature parity.
- Replace god modules, hidden global state, barrel imports, service locators, and compatibility layers with explicit ownership and direct dependencies. Effect services provided through layers (D16) are the sanctioned dependency mechanism; they count as explicit dependencies, not as a service locator.
- Foundation before features: no feature work until the Stage F exit gate issue (#120) is closed. Do not add code on top of untyped or `@ts-nocheck` code; rewrite what you depend on first. The one exception is a small fix in a `.vue` file that the baselines still list (see the rule for pages under [Repository Decisions](#repository-decisions)).
- Rewrite module by module into Effect behind characterized data and wire contracts (the FND-006 suite, #109). Whole-module rewrites are expected; untested big-bang replacements are not. Rewrites change structure, not behaviour.
- The backend is written in Effect (decision D16). Follow [docs/effect.md](docs/effect.md) and its reference module `src/server/jobs/clear-old-data.ts`: services and layers for dependencies, tagged errors for expected failures, `Schema` at every boundary, scopes for resources. The SDK and the Vue frontend do not use Effect.
- Typecheck both project configurations with `bun run typecheck` (Bun 1.5) and lint with `@cloudflare/oxlint-config` (decision D17). Early, next-generation tooling is deliberate; pin exact versions. Disable a lint rule only with a reason comment. Existing findings are baselined per rule and file in `scripts/lint/baseline.json`; the list only shrinks, and `bun run lint:baseline` prunes it after a fix. See [docs/lint.md](docs/lint.md).
- Keep runtime execution and package management on Bun, but use Bun APIs only where they make the design smaller, clearer, or measurably better.
- Keep SQLite as the only application database. Preserve the tested Uptime Kuma SQLite upgrade path and the `kuma.db` filename; do not add database backends for upstream parity.
- Keep the application recognizable while allowing internal and UI architecture to change substantially.
- Ship one compiled executable. Do not add Docker, compose, or parallel distribution paths unless explicitly requested.

## Repository Decisions

- Prefer `@/` path-alias imports across backend, frontend, scripts, and tests. Do not introduce relative imports (`./`, `../`) unless there is no practical alternative (for example auto-generated asset bundles, JSON `import ... with { type: "json" }` from a nearby file, or a tool that cannot resolve aliases).
- Import from the module that owns a symbol. Do not add barrel files, transitional re-export barrels, generic registries, or a new compatibility facade unless a real external contract requires one.
- Keep the UI simple: no blur and no decorative transparency. Use solid theme colours; transparency is only for meaning, such as the dimmed page behind a dialog, a disabled state or a chart fill.
- Create every Bootstrap modal with `createModalPreservingFocus` from `@/util/modal-focus`, not `new Modal`. Bootstrap focuses the dialog when the fade ends. Without the helper, that blurs a control the user already focused, closing an open vue-multiselect or native select and dropping typed keys. Keep the focus trap enabled and guard any additional `shown.bs.modal` autofocus. Call the helper in `mounted`. It also closes the dialog when the component unmounts, and follows a `show()` or `hide()` that comes during the fade once the fade ends. Callers do not wait for `shown.bs.modal` and do not call `dispose()` themselves.
- `src/wire/events.ts` has the type of every event between the page and the server, with its arguments, reply and data. A new or changed event goes there in the same change, and into the contract list `test/integration-test/contracts/events.ts`. The compiler compares it with what the server registers, and names a difference `differsFromWireEvents`. Register with `onRequest`, `onNotice` or `onOpenRequest`: a direct `socket.on` is compared with nothing. Run `bun run typecheck:ratchet` too, because only `strict` finds a value that can be missing on one side. The file has only types, so the page gets no Effect code from it. Where its type is narrower than the server's, say why in a comment.
- The frontend runs vue-i18n in legacy mode, whose mixin deletes `this.$t` when a component unmounts. Code that can run after unmount (socket acks, timers, code after `await` or in `.then`) must not call `this.$t`: drop stale results with a generation counter bumped in `beforeUnmount` (see `EditMonitor.vue`, `EditMaintenance.vue`), or use `i18n.global.t` from `@/i18n` when the result must still show, such as a toast.
- An error of a monitor check uses `checkError` from `@/server/connection-error`: dynamic values go into the template (checkError`Unexpected answer: ${answer}`), never into a joined string, so that what is private in them is hidden. Format an error with `describeConnectionError` before you log or store it.
- Lint enforces the import, re-export, and process-global state rules, and the Effect rules in rewritten directories ([docs/lint.md](docs/lint.md#guardrails)). Add each rewritten file or directory to `scripts/typecheck/strict-directories.txt`.
- Do not add `@ts-nocheck`, broad `any` facades, or process-global state. A file you rewrite must end up without `@ts-nocheck` and compile under `strict`. Type existing runtime contracts as they are instead of redesigning payloads for type convenience.
- Clear the type errors and lint findings of a page (its `.vue` files, #632) before you add a feature to it. This narrows the rule "do not add code on top of untyped or `@ts-nocheck` code" (see [Target Direction](#target-direction)) for one case only: a small fix in an existing `.vue` file that the type or lint baseline still lists may come first, as long as its counts do not go up. For features and for all `.ts` files that rule holds unchanged. `bun run typecheck:ratchet` fails when a `.vue` file gets more type errors than it had.
- Renames are intentionally breaking for configuration and external payloads; do not retain aliases. The only compatibility path is the automatic Uptime Kuma SQLite importer, while the `kuma.db` filename and tested upgrade path remain fixed.
- Do not add npm or Node fallback paths for default runtime, package-manager, or verification workflows.
- Do not restore upstream community files such as `CONTRIBUTING.md`, `CODE_OF_CONDUCT.md`, `SECURITY.md`, issue templates, PR templates, stale workflows, release workflows, or sponsor/funding files.
- Dependency update automation uses Renovate via `renovate.json`; do not restore Dependabot.
- `bunfig.toml` sets `minimumReleaseAge` to 14 days: `bun install` refuses any package version published less than 14 days ago. Exempt are only `@types/bun` and the packages the owner publishes: `@igloczek/astro-bun-adapter`, `astro-electron` and `@iglo.tech/iglo.base`. `renovate.json` has the same exemptions; keep both lists equal. For every other package, bump to the newest version that clears the guard; do not add exclusions or one-off overrides to install a fresher release.
- Release binaries are built and published by `.github/workflows/release.yml` on `v*` tag push.
- Production builds use native `bun build --compile --aot`. Keep Bun 1.5.0 for setup and Vite. For reproducible native builds, `scripts/build/build-binary.ts` installs the frozen compiler in `scripts/build/compiler/` and checks its revision. Update the three exact @oven versions, nested lockfile and revision together. Respect the 14-day release-age guard when regenerating that lockfile. Never silently substitute bytecode or a rolling canary.
- Build production binaries only on Linux, matching the target architecture and libc. Support only x64 and arm64 with glibc and x64 with musl. Cross-compilation fails. The pinned Alpine build environment supplies musl for Linux x64 only. Keep the executable as the sole distribution. Run `bun scripts/build/smoke-aot.ts ./iglo.monitor` after building to assert both a loaded AOT image and a working loopback API. See [measurements and reproduction](docs/perf/bun-aot.md).
- Gates run locally, in git hooks. CI (`.github/workflows/ci.yml`) runs only after a merge to `main` (and by hand via `workflow_dispatch`); it is a safety net, not the gate. Do not add CI jobs or pull-request triggers to replace a local check.
- `bunx playwright install-deps chromium` in `ci.yml` downloads about 36 MB of `.deb` files from the runner apt mirror, whose speed varies widely (0 s to about 250 s observed). `ci.yml` caches those files in `~/apt-archives`, keyed by runner image and Playwright version, so a warm run downloads nothing; keep that cache when changing the step. CI runs the two parts of the gate, `--only-e2e` and `--without-e2e`, on two machines at once, because one machine with 4 CPU threads took 8 to 13 minutes for both. Together they run exactly what `--full` runs; `verify-summary.test.ts` checks that. Workflow jobs start with the SHA-pinned `lockyer-labs/github-actions-hacks` step (before checkout, `docker: false`). Do not put main or release runs in a shared `concurrency` group: GitHub replaces a pending run in a shared group even with `cancel-in-progress: false`.

## Verification

`scripts/verify` is the one verification entrypoint. Local runs, the pre-push hook, and CI all call it, so a green local run means a green CI run.

```bash
scripts/verify --changed        # while iterating: lint, typecheck, and the backend tests affected by changes since origin/main (seconds to a minute); any server change also runs the auth-security and rate-limit tests
scripts/verify --changed HEAD~1 # same, against another base
scripts/verify                  # the full gate (same as --full, and as the two CI jobs together): about 8.5 minutes on a busy host with 6 CPU threads
```

**Time budget: the full gate, a CI run on `main` and a release build each take at most 10 minutes.** Measure a change of the gate, and when something gets near the budget, find the cause instead of dropping, skipping or loosening tests. What was learned about it is in [docs/perf/verify-gate.md](docs/perf/verify-gate.md).

How it stays fast, and what to keep in mind when you add tests:

- The backend gate discovers tests under `test/backend-test/` and `test/integration-test/`. Put Testcontainers suites under `test/backend-test/docker/` and run them with `bun run test:docker`. The gate rejects test files outside a recognized group and symbolic links under `test/`. A file that imports a test runner or uses its global functions needs a test filename; list a shared `harness.ts` in `helpers` in `scripts/test/run-backend.ts` instead (a direct `bun test <file>` does not check this). The gate sets `CI=true`, so only the Docker suites may use that variable: any name or exact string `CI` in another test file counts, but the modules that it imports are not checked. These checks catch honest mistakes: they do not look for tests inside a listed helper.
- `bun run test:coverage` reports backend line and function coverage in `coverage/backend/lcov.info`. The full and pre-push gates enforce the floors in `scripts/test/coverage-floors.json` in the same backend run. Add a measured floor when locking a rewritten source directory.
- Backend tests run with `bun test --parallel`, one isolated process per file. The runner sets a limit of 20 s for a test without its own; a direct `bun test <file>` keeps Bun's 5 s. A test that proves a time needs its own assertion or limit. A test must not use a fixed port or a shared directory: bind port `0` and create data directories with `fs.mkdtempSync(path.join(os.tmpdir(), ...))`.
- A test that opens the database file from another process must call `close()` on it, also when it only reads. A Bun process that exits without it takes SQLite's write lock for a moment, which can refuse or delay a write of the server.
- Start a real server with `launchServer` from `test/integration-test/server-process.ts` and take its port from `listening()`. It starts the server with `--port=0` and reads the port that this server logs. Do not look for a free port first: the server of another test can take it and then answer in its place. If the server exits early, `listening()` fails with its output.
- `scripts/verify` points `TMPDIR` at `/dev/shm/iglo-monitor-verify-<pid>` on Linux and removes it on exit, so test SQLite databases live on tmpfs. It also unsets `DISPLAY` and sets `BROWSER=true`.
- `test/integration-test/contracts/` is the characterization suite (#109): the socket events, the HTTP routes, the `kuma.db` schema and upgrades, and the requests of the notification providers, as a client sees them. Keep it free of `src/` imports, so that it survives a rewrite. A rewrite that changes an expectation or a snapshot changes a contract: say so in the PR. A comment such as `Bug #240` marks behaviour that is recorded but wrong; the fix for that issue changes the marked expectation. List a new event in `events.ts`; `events.test.ts` then requires a behaviour test for it. `scripts/verify --changed` does not select it for a server change, because the server is a separate process: run `bun run test:contracts`, which never writes a snapshot. The tests within a file share a server and depend on their order, so run whole files. The binary job of the gate runs the suite against the compiled binary too; set `IGLO_MONITOR_BINARY` to do that by hand, and `IGLO_TEST_SERVER_OUTPUT=1` to see the server output, here and in every other test that uses `launchServer`. After a failure, `scripts/test/run-backend.ts` prints the last 200 lines of each server that the failed test file started.
- `test/integration-test/source-server/` holds the checks that need a preload inside the server: a shifted clock, a clock that stands still until the test moves it (`fake-clock.ts`), and the count of socket listeners. Use `fake-clock.ts` for anything about when a check runs, instead of real waiting; waits below 100 ms still run in real time. A compiled binary cannot load one.
- To update snapshots, run `bun test <file> -u` for the whole file and review the diff. Do not add `-t`: it deletes the snapshots of the tests that the filter leaves out. Without `CI=true`, a plain `bun test` writes missing snapshots instead of failing. The recordings of the notification providers (`contracts/provider*.test.ts`) are stricter: a missing recording and one that no test uses both fail. To make them, set `IGLO_RECORD=1` as well. Changing an existing recording needs only `-u`, so the diff is what gets reviewed. [docs/contract-recordings.md](docs/contract-recordings.md) lists the intended changes; add yours.
- A whole test file is the unit of parallelism. Split a slow file by topic with a shared `harness.ts` next to it (see `test/integration-test/auth-security/` and `test/integration-test/maintenance/`) instead of growing it.
- Integration tests that start a real server kill it with `SIGKILL` in cleanup, because the data directory is discarded. A graceful `SIGTERM` stop costs a fixed 2 s (`shutdownFunction` sleeps), so keep it for restarts inside a test.
- Fixtures written straight into the database use `lowCostPasswordHash` (a minimal-cost Argon2id hash, auth-security harness), not production-cost hashing. `native-utils.test.ts` pins the production Argon2id parameters.
- `test/integration-test/auth-security/rate-limits.test.ts` asserts exact token counts. From source the server runs with a frozen `Date.now`; the compiled binary keeps the real clock, where a starved server refills tokens during a test, so `scripts/verify` runs the file alone after the parallel phase. Add tests with that kind of timing assumption there.
- End-to-end tests run as `IGLO_E2E_SHARDS` Playwright shards at once (by default two thirds of the CPU threads, or all of them for `--only-e2e`, but 3 to 6), each with its own server port (`IGLO_E2E_PORT`), data directory (`IGLO_E2E_DATA_DIR`), and output directory (`IGLO_E2E_OUTPUT_DIR`). Plain `bun run test-e2e` still uses port 30001 and `data/playwright-test`. More shards than that are slower on a busy host, not faster. The full gate needs about 9 GB of memory, of which the Effect check takes almost 4. `scripts/verify` gives each shard every nth test (`scripts/test/e2e-shards.ts`), so the tests of one file run on different servers: a test must not depend on another test of its file, and it refuses `describe.serial`. At the end it compares the reports with the list of all tests and fails unless each test passed exactly once. It passes `--retries=2 --forbid-only`, which is what the Playwright config applies under `CI`, and lists tests that passed only on retry as flaky. It also prints the path of the trace of each first failure; `error-context.md` next to it has the error and the page. The next run deletes both. A trace contains what the test typed, also passwords: never commit or upload one.
- The binary build regenerates the frontend assets in `dist/`, so every build finishes before any test starts. It runs next to lint and typecheck. Parallel jobs may regenerate `out/kuma.db` at once; the generator publishes it with a rename.
- `--paths FILE` is the pre-push mode: it runs only the checks the listed paths need.

Git hooks are the gate. Install them once per clone (the setting is shared by all worktrees of the clone):

```bash
bun run hooks:install
```

- **pre-commit** (seconds): formats staged files with `bun fmt`, then lints them with `oxlint`, the lint suppression and Vue directive checks, and `stylelint` and runs `bun run typecheck`.
- **pre-push** (as long as the full gate at most): runs `scripts/verify --paths` for the paths the push changes: lint, typecheck and its ratchet, frontend build, and backend, end-to-end and compiled-binary tests. A path starts the end-to-end and the compiled-binary tests unless an exception list in `scripts/verify` names it: server-only paths skip the first, frontend-only paths the second, and tooling skips both. Documentation-only pushes skip the app checks. The tree must be clean, because the checks run against it.
- `scripts/verify` (or `bun run verify`) runs every check by hand. The [typecheck ratchet and strict rollout](docs/typecheck.md) explains how to lock a rewritten directory and refresh the baseline with `bun run typecheck:ratchet --update`.
- Never bypass the hooks (`--no-verify`). If a hook fails, fix the cause. If `main` CI fails after a merge, fixing it comes before any other work.

The pre-commit hook formats staged files with `bun fmt` before each commit. It formats whole files and re-stages them, so partial staging (`git add -p`) is not preserved. Requires Bun (auto-discovered), `perl`, and paths excluded in `.oxfmtrc.json` `ignorePatterns` to stay aligned with the hook’s pre-filter. The hooks and `scripts/verify` use the `bun` on your `PATH`, and the gate prints its version first: tests fail in confusing ways under an older one. If a Git GUI strips the environment, set `BUN_BIN` to the absolute path of your `bun` executable.

Setting up a fresh Linux host (for example a new agent machine):

- `bun install --frozen-lockfile`, `bunx playwright install --with-deps chromium` (the version pinned in `package.json`; `--with-deps` also installs Chromium's system libraries; it runs `apt-get` through sudo on every call, so drop it once they are installed), and `bun run hooks:install`.
- The compiled-binary test records a `ping` monitor heartbeat, so the host needs the system `ping` binary (`iputils-ping` on Ubuntu). Without it the `binary` job fails with `Expected: 1, Received: 0` at `notification-provider-binary.test.ts`.
- Before an ad hoc Playwright run, run `bun run build:frontend` so `dist/` contains the current frontend.
- To reproduce a load-dependent e2e flake, run the one test with `--repeat-each N --retries=0` and its own `IGLO_E2E_PORT`, `IGLO_E2E_DATA_DIR`, and `IGLO_E2E_OUTPUT_DIR`, next to about two busy loops per core, and kill the loops afterwards.

Individual checks, when you need only one:

```bash
bun install --frozen-lockfile
bun run lint
bun run typecheck
bun run build
bun run test:backend   # runs rate-limit tests alone after the parallel tests
bun run test-e2e
```

Current backend smoke start:

```bash
./iglo.monitor --port=3001 --data-dir=./data/smoke
```

Development smoke start:

```bash
bun src/server/server.ts --port=3001 --data-dir=./data/smoke
```

A rewrite into Effect also reports against the budget in [docs/perf/effect-runtime.md](docs/perf/effect-runtime.md); compare compiled binaries with `scripts/benchmark/compiled-pairs.ts`.

Runtime, memory, dependency, database, networking, and monitor-scheduling changes must include before/after measurements. Store benchmark outputs under `docs/perf/` when the task specifies a report.

Documentation-only changes do not require app tests; verify links, filenames, and `git status`.
