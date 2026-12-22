# Bun Backend Tests

Documentation: https://bun.sh/docs/test

Create a test file in this directory with the name `*.test.ts`.

The local gate discovers test files here and in `test/integration-test/`.

> [!TIP]
> Writing great tests is hard.
>
> You can make our live much simpler by following this guidance:
>
> - Use `describe()` to group related tests
> - Use `test()` for individual test cases
> - One test per scenario
> - Use descriptive test names: `function() [behavior] [condition]`
> - Don't prefix with "Test" or "Should"

## Template

```ts
import { describe, expect, test } from "bun:test";

describe("Feature Name", () => {
    test("function() returns expected value when condition is met", () => {
        expect(1).toBe(1);
    });
});
```

## Mocking

Use Bun's native mocks for `node:test`-style `mock.method` / `mock.fn` patterns:

```ts
import { describe, expect, spyOn, test } from "bun:test";

test("spies on a module method", async () => {
    const spy = spyOn(SomeModule, "method").mockImplementation(async () => "ok");
    try {
        // exercise code under test
        expect(spy).toHaveBeenCalled();
    } finally {
        spy.mockRestore();
    }
});
```

For standalone function mocks, use `mock()` from `bun:test` (`mock.fn()` in Node maps to `mock(() => undefined)`).

## Run

```bash
bun run test:backend    # backend and integration suites, with rate limits run last
bun run test:docker     # Docker-backed suites only, requires a working Docker daemon
bun run test:coverage   # parallel backend and integration tests with an LCOV report
```

Put tests that use Testcontainers in `test/backend-test/docker/`. Verification checks
that test files belong to a verification group. The Docker suite runs one isolated file at a time to avoid overlapping service startups. The
rate-limit suite runs alone after the parallel tests, including when targeting the
compiled binary. Playwright and the notification-provider binary suite keep their
own entrypoints.

Run `bun run build:frontend` before invoking the backend or coverage script from a
fresh checkout. `bun run test:coverage` writes `coverage/backend/lcov.info`. The full and pre-push gates check
the same line and function floors with its existing parallel backend run. Coverage
counts TypeScript loaded in the test workers. Separate application processes
started by integration tests are outside that report.

The production WebSocket lifecycle tests can also target a compiled executable without changing their assertions:

```bash
IGLO_MONITOR_BINARY=./iglo.monitor bun test ./test/backend-test/monitor-lifecycle.test.ts
```

An opt-in case exercises a real local Chrome/Chromium process, screenshot serving, settings-triggered owner
replacement, pause during an active navigation, relaunch, and process cleanup on shutdown. Without
`IGLO_MONITOR_BINARY` it runs against source; with the variable it runs against the compiled executable:

```bash
IGLO_MONITOR_BINARY=./iglo.monitor \
IGLO_MONITOR_REAL_BROWSER_CHROME=/usr/bin/chromium \
bun test ./test/backend-test/monitor-lifecycle.test.ts --test-name-pattern "real-browser monitor completes"
```

To verify the single-file release contract, the standalone variant copies the executable into a fresh temporary
directory with no package manifest or `node_modules`, starts it from that directory without Bun module paths, and
runs the same real Chromium, screenshot, pause, delete, and shutdown checks:

```bash
IGLO_MONITOR_BINARY=./iglo.monitor \
IGLO_MONITOR_STANDALONE_BINARY=1 \
IGLO_MONITOR_REAL_BROWSER_CHROME=/usr/bin/chromium \
bun test ./test/backend-test/monitor-lifecycle.test.ts --test-name-pattern "copied standalone binary"
```

Source runs also include a development-only SQLite snapshot scenario. It verifies browser cleanup before restore
completion, post-swap database recovery, restored settings, and a fresh owner after rehydration:

```bash
IGLO_MONITOR_REAL_BROWSER_CHROME=/usr/bin/chromium \
bun test ./test/backend-test/monitor-lifecycle.test.ts --test-name-pattern "SQLite restore retires"
```

A separate test-only opt-in uses a Chromium wrapper that stalls before the Playwright handshake and a loopback remote
WebSocket that never answers. It verifies settings and test callbacks, remote-browser edit/delete, SQLite restore,
and `SIGTERM` cannot return while the matching process tree or socket is still live. The snapshot cases run only
against source; the other cases exercise source or the compiled executable:

```bash
IGLO_MONITOR_PENDING_BROWSER_ACQUISITION=1 \
bun test ./test/backend-test/monitor-lifecycle.test.ts \
  --test-name-pattern "pre-handshake|remote-browser (test|edit)|SIGTERM"

IGLO_MONITOR_PENDING_BROWSER_ACQUISITION=1 \
IGLO_MONITOR_BINARY=./iglo.monitor \
bun test ./test/backend-test/monitor-lifecycle.test.ts \
  --test-name-pattern "pre-handshake|remote-browser (test|edit)|SIGTERM"
```
