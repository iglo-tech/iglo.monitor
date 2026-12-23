# Effect house style

The backend is written in Effect 4 ([north star](north-star.md), D16). This page is the pattern to copy.
The Vue frontend and `sdk/` do not use Effect.

**Reference module:** [`src/server/jobs/clear-old-data.ts`](../src/server/jobs/clear-old-data.ts) with
[its test](../test/backend-test/clear-old-data.test.ts). When this page and that module disagree, fix one of them.

**Library documentation:** `node_modules/effect/AGENTS.md` and `node_modules/effect/ai-docs/` match the pinned
version. Read them instead of relying on memory: Effect 3 examples do not compile here (`Context.Tag`,
`Effect.Service` and `Effect.catchAll` are gone).

## Imports

Import each module from its own path, never from the package root:

```ts
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as BunRuntime from "@effect/platform-bun/BunRuntime";
```

Importing `{ Effect } from "effect"` loads every module. It costs about 3 MB more in the executable and 2 MiB more memory
at startup ([measurements](perf/effect-runtime.md#import-style)).

## Services and layers

- A service is a class extending `Context.Service`, with its interface as the second type parameter and an identifier
  made of `iglo.monitor/` and its path.
- Its implementation is a static `layer`. The layer reads its dependencies with `yield*`, so they show up in its type.
  Methods return effects that need nothing else (`R` is `never`).
- One service per responsibility. Do not pass services as function arguments and do not keep an instance in a module
  variable.
- Every user capability is a **query** or **command** service without transport code (D14).
- Use `Effect.fn("Service.method")` for a method with arguments, and `Effect.gen` for one without. Use
  `Effect.fnUntraced` on paths that run for every heartbeat or ingested record.

## Runtime and interop

- [`app-runtime.ts`](../src/server/app-runtime.ts) is the only composition root: one `ManagedRuntime`. Add new layers
  there. Nothing else calls `ManagedRuntime.make`.
- [`app-lifecycle.ts`](../src/server/app-lifecycle.ts) runs the process. A signal stops the server, then disposes the
  runtime, then exits with 0. A second signal exits at once.
- **Promise code calling Effect:** pass it the `AppRuntime` and call
  `runtime.runPromise(DataRetention.use((retention) => retention.clearOldData))`. Do this only at the edge that is not
  rewritten yet. `Effect.runPromise`, `runSync` and `runFork` appear only in tests.
- **Effect calling Promise code:** wrap the old instance in a service with a `layerFrom...` constructor that turns
  rejections into a tagged error, as [`services/sqlite.ts`](../src/server/services/sqlite.ts) does. Expose only the
  methods you need. The rewrite of that module replaces the layer; its users do not change.
- `AppRuntime` exposes only what Promise code calls. Provide the rest to the layers that need it.

## Errors

- An **expected failure** is a `Schema.TaggedError` in the error channel. Give it a `message`, and a
  `cause: Schema.Defect()` when it wraps another error. `Effect.tryPromise` always gets a `catch` that builds one.
- A **bug** is a defect: `Effect.die`, or `Effect.orDie` for a failure that cannot happen. Do not catch defects.
- Handle errors by tag (`Effect.catchTag`) where something useful can be done. Otherwise let the type carry them up.
- Services never build HTTP, socket or MCP responses. The adapter that owns the transport maps every tag to its
  response: a status code, a socket `{ ok: false, msg }` reply, or an MCP tool error. A defect becomes a generic error
  for the client and a full log line for the owner.

## Schema at every boundary

- Decode socket payloads, HTTP bodies, MCP inputs, ingest, config, settings and database rows with `Schema`. Do not
  cast and do not write predicates by hand.
- A boundary service takes the schema as an argument, so `unknown` never reaches its caller:
  `sqlite.getAll(MonitorRow, "SELECT id FROM monitor")`.
- Data from outside can be wrong: keep `SchemaError` in the error channel, or map it to a tagged error. Rows that we
  wrote ourselves cannot: a mismatch is a defect.
- Define a schema once, at module level.

## Resources and shutdown

- Acquire with `Effect.acquireRelease` inside a layer. The runtime releases in reverse order of dependencies.
- Start background work with `Effect.forkScoped` in a layer, so that disposal interrupts it.
- `acquireRelease` cannot be interrupted while it acquires. If acquiring can take long, register
  `Effect.addFinalizer` first and then do the interruptible work, as `app-lifecycle.ts` does.
- Pass the `signal` that `Effect.tryPromise` provides to `fetch` and other calls that accept one. Without it,
  interruption abandons the promise but does not stop its work.

## Config

Read configuration with `Config` (`Config.Port("IGLO_MONITOR_PORT")`, `Config.Redacted(...)` for secrets) while a layer
is built, never with `process.env` in a method. #111 adds the config service that also reads command-line arguments.
Until then, take an existing value from the composition root.

## Logging

Use `Effect.logDebug`, `logInfo`, `logWarning` and `logError`. Name the module once per operation with
`Effect.annotateLogs(logModule("clearOldData"))`. [`services/logging.ts`](../src/server/services/logging.ts) sends them
to the existing logger, so the format, the JSON mode and `IGLO_MONITOR_HIDE_LOG` keep working. Never log secrets.

## Time and tests

- Read time with `Clock.currentTimeMillis`, and wait with `Effect.sleep` or `Schedule`. `Date.now()`, `new Date()`,
  `setTimeout` and SQL's `'now'` ignore the test clock. Bind the time as a parameter instead.
- Tests use `bun:test`. Provide `TestClock.layer()`, move time with `TestClock.setTime` or `TestClock.adjust`, and end
  with `Effect.runPromise`.
- Replace dependencies with `Layer.succeed(Service, fake)`. Prefer a real SQLite database in a temporary directory to a
  fake `Sqlite`.
- Assert on expected failures through `Effect.result`.

## Concurrency

- Every fan-out states its limit: `Effect.forEach(items, f, { concurrency: 10 })`. The default is sequential.
  `"unbounded"` needs a comment saying what bounds the input.
- Limit work across callers with a `Semaphore` owned by a service. Queues are bounded, and the code states what happens
  when one is full (P1, D4).
- Give every network call an `Effect.timeout`, and every `Schedule` for retries an end.

## Modules we do not use

These need a decision in a PR that changes this list:

| Module                                                                   | Reason                                                     |
| ------------------------------------------------------------------------ | ---------------------------------------------------------- |
| Package roots (`effect`, `@effect/platform-bun`)                         | Load everything, see Imports                               |
| `effect/ui`, `effect/reactivity`                                         | The frontend is Vue                                        |
| `effect/cluster`, `effect/workflow`, `effect/workers`, `effect/eventlog` | One process, one SQLite database                           |
| `effect/rpc`, `effect/http-api`, `effect/graphql`                        | MCP is the machine interface, and wire formats are fixed   |
| `effect/ai`, `effect/chat`, `effect/cli`, `effect/devtools`              | No use in the product                                      |
| `effect/persistence`                                                     | Durable state lives in our own tables                      |
| `effect/sql`                                                             | Undecided: #110 owns database access                       |
| `effect/http`                                                            | Undecided: #116 owns routes, #117 owns the outgoing client |

## Checks

`bun run typecheck:effect` finds mistakes that compile, above all an effect that is created but never run. `scripts/verify`
runs it on every file that imports Effect. `bun check` does not load tsconfig plugins, so this uses the command of
`@effect/language-service`, which works with the TypeScript 6 dependency that `vue-tsc` already needs.

Upgrade `effect` and `@effect/platform-bun` together, to the same exact version.
