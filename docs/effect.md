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

Importing `{ Effect } from "effect"` loads every module, which costs memory and about 3 MB of executable
([measurements](perf/effect-runtime.md#import-style)). Lint rejects it.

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
  there. Only the scripts in `scripts/admin/` make a small runtime of their own.
- [`app-lifecycle.ts`](../src/server/app-lifecycle.ts) runs the process: see [exit codes](#exit-codes).
- **Order of the start:** the layers are built before anything else of the server exists, one after another: the
  configuration, the data directory with `error.log`, the HTTPS settings, the database, and then everything that uses it.
  A mistake in the options therefore stops the start before the database is upgraded.
- **The database** is opened, upgraded and closed by [`KumaDatabase`](../src/server/services/kuma-database.ts). A layer
  that depends on `Sqlite` or `KumaDatabase` can query while it is built. It must not listen or start checks there: a
  later layer can still fail.
- `recordStartFailure` writes to `error.log` why one of these layers could not be built. Put a new layer that the server
  cannot start without inside it.
- **Another database file** gets a service of its own around `makeDatabaseConnection`, with its own store, template and
  upgrades. It knows nothing of `kuma.db`.
- **The snapshot routes of the end-to-end tests** close and open the same connection with `KumaDatabase`, inside
  `maintain`. The rescue commands in `scripts/admin/` build the same layer in a runtime of their own.
- **Promise code calling Effect:** pass it the `AppRuntime` and call
  `runtime.runPromise(DataRetention.use((retention) => retention.clearOldData))`. Do this only at the edge that is not
  rewritten yet. `Effect.runPromise`, `runSync` and `runFork` appear only in tests,
  except for the transaction in `services/sqlite.ts`. A service that many old modules use may keep its class as a thin
  Promise wrapper, as [`settings.ts`](../src/server/settings.ts) does, until they are rewritten.
- **Effect calling Promise code:** wrap the old instance in a service with a `layerFrom...` constructor that turns
  rejections into a tagged error, as [`services/sqlite.ts`](../src/server/services/sqlite.ts) does. Expose only the
  methods you need. The rewrite of that module replaces the layer; its users do not change.
- **Starting, pausing or deleting a monitor** goes through
  [`MonitorLifecycle`](../src/server/services/monitor-lifecycle.ts), also from Promise code (`MonitorLifecycleClient`).
  It makes the changes of one monitor wait for each other. Work that belongs into such a turn runs in `change`, and
  restarts the monitor with the `restart` that it gets: `start` would wait for its own turn forever.
- `AppRuntime` exposes only what Promise code calls. Provide the rest to the layers that need it.

## Errors

- An **expected failure** is a `Schema.TaggedError` in the error channel. Give it a `message`, and a
  `cause: Schema.Defect()` when it wraps another error. `Effect.tryPromise` always gets a `catch` that builds one.
- A **bug** is a defect: `Effect.die`, or `Effect.orDie` for a failure that cannot happen. Do not catch defects to
  continue. Only a transport adapter turns them into a reply, and a background fiber logs them.
- Handle errors by tag (`Effect.catchTag`) where something useful can be done. Otherwise let the type carry them up.
- Services never build HTTP, socket or MCP responses. The adapter that owns the transport maps every tag to its
  response: a status code, a socket `{ ok: false, msg }` reply, or an MCP tool error. A defect becomes a generic error
  for the client and a full log line for the owner, unless a characterized reply (#109) says otherwise.

A socket handler registers its events with [`socket-session.ts`](../src/server/socket-session.ts). `onRequest` checks the
login, decodes the arguments, runs the service, and maps the result to the existing reply. `onNotice` is for an event
without a reply:

```ts
const DeleteThing = Schema.Tuple([Schema.Number]);

onRequest(runtime, socket, { event: "deleteThing", args: DeleteThing }, (userID, [id]) =>
    Things.use((things) => things.delete(userID, id)).pipe(Effect.as({}))
);
```

The client reads the `message` of an error, so map one that says too much to a `RequestRefused`.

## Schema at every boundary

- Decode socket payloads, HTTP bodies, MCP inputs, ingest, config, settings and database rows with `Schema`. Do not
  cast and do not write predicates by hand.
- A boundary service takes the schema as an argument, so `unknown` never reaches its caller:
  `sqlite.getAll(MonitorRow, "SELECT id FROM monitor")`.
- Data from outside can be wrong: keep `SchemaError` in the error channel, or map it to a tagged error.
- **Database rows can be wrong too.** `kuma.db` may be imported, and SQLite stores text in a number column. `getAll` with
  a row schema treats a mismatch as a defect and fails the whole query. Use it only for what the database guarantees,
  such as an `INTEGER PRIMARY KEY` or a `COUNT(*)`. Decode user data row by row, so that one bad monitor does not stop
  the others, and log which row was left out:

    ```ts
    const readMonitors = Effect.gen(function* () {
        const sqlite = yield* Sqlite;
        const rows = yield* sqlite.getAll(Schema.Record(Schema.String, Schema.Unknown), "SELECT * FROM monitor");
        const [monitors, errors] = yield* Effect.partition(rows, (row) =>
            decodeMonitor(row).pipe(Effect.mapError((error) => `Monitor ${row.id} is not valid: ${error.message}`))
        );
        yield* Effect.forEach(errors, (message) => Effect.logError(message), { discard: true });
        return monitors;
    });
    ```

    A command that deletes or overwrites data must not act on a value it could not read, nor replace it with a
    default. It logs a warning and changes nothing, or returns a tagged error.

- `Schema.Struct` drops unknown keys without an error. When you write a decoded value back, as with monitor or
  notification config, keep the original object or the keys are lost.
- When you port a check, accept every stored value that worked before (`keepPeriodDays` in the reference module).
- Define a schema once, at module level.

## Transactions

`sqlite.transaction(effect)` stores every write of the effect or none of them:

```ts
const rename = Effect.fn("Things.rename")(function* (id: number, name: string) {
    const sqlite = yield* Sqlite;
    yield* sqlite.transaction(
        Effect.gen(function* () {
            yield* sqlite.exec("UPDATE thing SET name = ? WHERE id = ?", [name, id]);
            yield* history.add(id, "renamed");
        })
    );
});
```

- **Services called inside join it.** The fiber carries the transaction, so `history.add` needs no transaction argument.
- **The effect must not wait.** `bun:sqlite` is synchronous, so the whole transaction runs without giving up the thread.
  Read files, hash passwords, call the network and read other databases before it, and notify others after it. An effect
  that waits dies at once with a clear message, and its writes are undone. It can therefore never wait for itself. What it
  had already started outside the database, such as a request, is not undone.
- **One statement after another.** Do not fork inside and do not use `concurrency`. If fibers of one transaction take
  turns, it fails and is undone, with a message about waiting or about another transaction that names the wrong cause.
- **It takes the write lock at its start** (`BEGIN IMMEDIATE`). If another program holds the lock, the transaction waits
  for up to 5 s and is then refused before the effect runs. One read needs no transaction. Several that belong together
  use `sqlite.readTransaction(effect)`: it reads one state of the database and does not wait for the writes of other
  programs. `exec`, `query` and `transaction` die inside it, but `getAll` does not notice a write with `RETURNING`, so
  never put one there.
- **One database.** Calling the service of another database inside dies before that call starts.
- **Failure:** an expected failure, a defect or a failed `COMMIT` undoes everything. A failed `COMMIT` is a `SqliteError`.
- **Nested:** a transaction inside another one is a savepoint. If it fails and the outer one handles that, only the
  nested writes are undone.
- **Interruption** while it waits for its turn cancels it: nothing runs. Once it has started it finishes and commits, and
  the interruption takes effect afterwards. The caller then does not learn that it committed.
- **Memory that follows the database** changes in `sqlite.afterCommit(callback)`, called inside the transaction. The
  callback runs in one step with the commit of the outermost transaction, and not at all if the writes are undone. Read
  past the memory when `sqlite.inTransaction` is true, and let no read that began before the change fill the memory again.
  [`SettingsStore`](../src/server/services/settings-store.ts) does all three.
- **After the end**, a fiber forked inside or a finalizer of an outer scope gets a `SqliteError`. That also holds for a
  nested transaction, even while the outer one goes on.
- `BEGIN`, `COMMIT`, `ROLLBACK`, `SAVEPOINT` and `RELEASE` are refused inside.
- **Large writes:** timers, heartbeats and sockets stall until a transaction ends, and transactions one after another give
  them no turn either. Split the work into batches of bounded size, with `yield* Effect.yieldNow` between them.
- **Models:** SQL written by hand skips `normalizeRowForStore` and the check of the column names, which `saveModel` applies. A
  conversion has to keep that mapping of names and values. `saveModel` also leaves out a column that the table has but
  the application does not know, so write only the columns you change.

### Repositories

A repository is the service that owns the SQL of one table, or of a table with its links. It lives in
`src/server/repositories/`. [`proxies.ts`](../src/server/repositories/proxies.ts) is the pattern to copy, with
[its tests](../test/backend-test/repositories.test.ts).

- **Name:** the thing in one row, then `Repository`: `DockerHostRepository`. Plain names such as `Notifications` are for
  the services that do something with it.
- **Shape:** one service per table with methods named after what the user does (`list`, `add`, `change`, `delete`), built
  on `Sqlite`. Every method that touches the rows of an account takes the account. "Not found" is a tagged error, also for
  a row of another account. Add the layer to `repositories` in `app-runtime.ts`.
- **Name the columns,** in every read and write. A table can have columns that the application does not know, because
  another program added them. They must not get into a list, and a change must leave their values alone. Never use
  `SELECT *`, and update only the columns that the method changes.
- **Read with [`storedTable`](../src/server/repositories/stored-table.ts).** It checks only `id` and decodes each row on
  its own. A row without a readable ID is logged and left out, and never breaks the list. Every other value is `unknown`
  and stays visible as it is stored, so that the user can find and repair it. Do not write this rule again for a table,
  and do not turn an odd value into a default there. Code that needs a value checks it where it uses it, and its message
  names the row and the column.
- **Write with `sqlite.query`** if the method needs an answer: the ID of a new row, or whether a row was there. `getAll`
  has no rows if a table does not exist, so a write through it can report "not found" and hide the real error. `query`
  fails instead. It also undoes the write if the returned rows do not match their schema, so that a method never reports a
  failure for something that is stored.
- **Ask for `RETURNING 1 AS found`, not for the ID,** if the method only needs to know that there was a row. `findsRow` in
  `stored-table.ts` does that. The ID of an imported row can be too large for JavaScript. One statement that checks the
  account and writes is better than a read before the write.
- **Input:** the fields of a client are `unknown` until #114 decodes them in the handler. SQLite refuses what it cannot
  store.

**Taking part in the transaction of a caller** needs no code. A method called inside `sqlite.transaction` uses that
transaction, because the fiber carries it:

```ts
yield *
    sqlite.transaction(
        Effect.gen(function* () {
            const id = yield* hosts.add(input, userID);
            yield* history.add(id, "created");
        })
    );
```

For that to work, a repository keeps these rules:

- **It does not wait** for anything but its own statements: no network, no file, no hash, no `Promise`. The caller does
  that before the transaction, or passes in the result, as with the hash of an API key.
- **It does not announce anything.** Sockets, running monitors and logs of success belong to the caller, after the
  transaction. If memory has to change in one step with the rows, the owner of that memory uses `sqlite.afterCommit`
  inside. It waits for the commit of the outermost transaction, so a method need not know whether it has a caller with one.
- **A method with several writes opens its own transaction.** Inside another one that is a savepoint. If the caller
  handles the error and goes on, only the writes of this method are undone.
- **It lets errors pass.** A tagged error or a `SqliteError` that leaves the transaction undoes all of it. If the caller
  catches it inside, the transaction goes on and commits the rest.
- **A value read before the transaction may be old.** Read again inside what the decision depends on.

Socket handlers that are not rewritten yet get the runtime and call `runtime.runPromise(DockerHostRepository.use(...))`. The error
that rejects has the message that the client gets. The checks of the monitors cannot reach the services before #113 and
read these tables with SQL of their own, also with named columns.

### Code that is not rewritten

Modules that still use `store.begin()` keep their own rules: every call that does not go through that transaction object
waits until it ends, so code between `begin()` and `commit()` must not call an Effect service, nor anything else that uses
the store. Convert the whole transaction at once.

### Why not `effect/sql`

We keep our own small service, for these reasons (`effect` 4.2.1):

- The modules that are not rewritten yet use the Promise store, and both must share one connection and one queue. The
  official client, `@effect/sql-sqlite-bun`, opens its own database behind its own semaphore and accepts neither.
- Its transactions allow waiting. With one connection, a call that does not go through the fiber's transaction then waits
  for itself.

Reconsider it when the Promise store is gone (#112, #114, #115).

## Resources and shutdown

- Acquire with `Effect.acquireRelease` inside a layer. The runtime releases in reverse order of dependencies.
- Start background work with `Effect.forkScoped` in a layer, so that disposal interrupts it. Nobody sees a forked fiber
  fail: end its effect with `Effect.tapCause((cause) => Effect.logError("...", cause))`.
- For fibers that come and go by key, such as one per monitor (#112), use a `FiberMap` owned by the layer. `FiberMap.run`
  asks the previous fiber of the key to stop but does not wait for it. Await its end where two must never overlap.
- Interruption can land between any two steps. Wrap writes that belong together, such as a heartbeat and its statistics,
  in `Effect.uninterruptible`, and keep the check and its waiting outside.
- `acquireRelease` cannot be interrupted while it acquires. If acquiring can take long, register
  `Effect.addFinalizer` first and then do the interruptible work, as `app-lifecycle.ts` does.
- Pass the `signal` that `Effect.tryPromise` provides to `fetch` and other calls that accept one. Without it,
  interruption abandons the promise but does not stop its work. If the work uses the database and has no signal, make it
  `Effect.uninterruptible`, or disposal closes the database while it still runs.

### Exit codes

The same rules hold from the moment the services are built. `server.ts` calls `runApp` before it uses a service.

| Event                                                                         | Result                                                  |
| ----------------------------------------------------------------------------- | ------------------------------------------------------- |
| SIGINT or SIGTERM                                                             | Stops the server, disposes the services, exits with 0   |
| Another signal while stopping, the same or a different one                    | Exits at once: 130 for SIGINT, 143 for SIGTERM          |
| A configuration error                                                         | Prints the reason, stops what had started, exits with 1 |
| The server cannot start listening for another reason                          | Logs the cause, stops what had started, exits with 1    |
| Later start work fails (monitors, jobs, tunnel)                               | Logs the cause and keeps running                        |
| Building a service fails for another reason, or stopping or a finalizer fails | Logs the cause, exits with 1                            |

`Graceful shutdown successful!` is the last line, after the database is closed, and appears only with exit code 0. A
signal before the server exists ends the build of the services and closes what they have opened.

A stop first ends the monitors and then takes no new connections. `DatabaseMaintenance.finish` lets nothing new in and
waits for the requests that run and for maintenance, including its recovery from a failure. This wait has no limit of its
own: it lasts as long as the slowest request, and an outgoing HTTP call gives up after 5 minutes by default. Then the
WebSockets are closed, and clients have up to 5 s to read the replies that are left (`http-replies.ts`). Only after that
the services are disposed. A second signal ends the stop at once.

A configuration error is a `ListenerTlsError` or a `DataDirectoryError`. It prints one line at once,
`The server did not start: <reason>`, which `IGLO_MONITOR_HIDE_LOG` does not hide. The details with the full cause go
to `error.log`, or to the console if that file cannot be written.

## Config

[`AppConfig`](../src/server/services/app-config.ts) holds every argument and variable that the server reads. It is built
once, when the server starts, and nothing reads `process.env` after that. Add a new value there with `Config`, keep a
secret in `Redacted`, and take the service as a dependency. Modules that are not rewritten yet find the same values in
`server.config` and the paths of [`DataDirectory`](../src/server/services/data-directory.ts) in `server.dataPaths`.

These reads stay outside:

| Read                                                                         | Reason                                                                                                       |
| ---------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `NODE_ENV` in `runtime-flags.ts`                                             | The build replaces the literal. `Config` would let the environment open the `/_e2e` routes of the executable |
| The defaults set in `runtime-flags.ts`                                       | Child processes inherit them                                                                                 |
| `process-helper.ts`                                                          | Passes the environment on to child processes                                                                 |
| `logger.ts`                                                                  | It prints before the services exist. It reads the environment once, when it loads                            |
| Windows browser paths, `notification_proxy`, the test hooks of `tls-cert.ts` | Until the rewrite of these modules (#113, #117)                                                              |

Embedded files have two owners. [`DatabaseTemplate`](../src/server/services/database-template.ts) provides the template
of `kuma.db`; the generated entry registers its path. `iglo-monitor-server.ts` and `bun-http-server.ts` still read the
frontend files from `embedded-assets.ts`, until #116.

## Logging

Use `Effect.logDebug`, `logInfo`, `logWarning` and `logError`. Name the module once per operation with
`Effect.annotateLogs(logModule("clearOldData"))`. [`services/logging.ts`](../src/server/services/logging.ts) sends them
to `writeLog` in [`logger.ts`](../src/server/logger.ts), so the format, the JSON mode and `IGLO_MONITOR_HIDE_LOG` are the
same for both. The synchronous `log` in `logger.ts` is for modules that are not rewritten yet, until #118. Never log
secrets.

[`ErrorLog`](../src/server/services/error-log.ts) writes unexpected errors to `error.log` in the data directory. Use
`record` for an error that is printed as well. `append` fails with `ErrorLogError` if the file cannot be written.
The handlers of unexpected errors use `makeRecordError`: it never fails and also works after the runtime is disposed.

## Time and tests

- Read time with `Clock.currentTimeMillis`, and wait with `Effect.sleep` or `Schedule`. `Date.now()`, `new Date()`,
  `setTimeout` and SQL's `'now'` ignore the test clock. Bind the time as a parameter instead.
- Tests use `bun:test`. Provide `TestClock.layer()`, move time with `TestClock.setTime` or `TestClock.adjust`, and end
  with `Effect.runPromise`.
- `TestClock.adjust` does not wait for real I/O, so a loop that awaits a socket or a timer outside Effect does not advance.
  Fake network calls. The SQLite store works, because its calls finish without waiting.
- Replace dependencies with `Layer.succeed(Service, fake)`. Prefer a real SQLite database in a temporary directory to a
  fake `Sqlite`.
- Assert on expected failures through `Effect.result`.

## Concurrency

- Every fan-out states its limit: `Effect.forEach(items, f, { concurrency: 10 })`. The default is sequential.
  `"unbounded"` needs a comment saying what bounds the input.
- Limit work across callers with a `Semaphore` owned by a service. Queues are bounded, and the code states what happens
  when one is full (P1, D4).
- Give every network call an `Effect.timeout`, and every `Schedule` for retries an end.
- Maintenance that must have the database for itself, such as clearing history, goes through
  [`DatabaseMaintenance`](../src/server/database-maintenance.ts): `maintain` waits for the work that has started and holds
  back new work, and `run` wraps ordinary work such as a request or a heartbeat write. Do not call either inside the
  other or inside itself: `maintain` would wait for the work around it forever. Keep `run` interruptible while it waits.
  Promise code uses the same gate through `DatabaseMaintenanceCoordinator`, until #112, #114 and #116.

## Notification providers

#117 rewrites them in batches. The new ones are in `src/server/notifications/providers/`, the old ones in
`src/server/notification-providers/`. Start from
[`pushover.ts`](../src/server/notifications/providers/pushover.ts), and from
[`webhook.ts`](../src/server/notifications/providers/webhook.ts) if the provider has templates or headers.

| Need                                            | Use                                                                                   |
| ----------------------------------------------- | ------------------------------------------------------------------------------------- |
| A provider                                      | `export default defineProvider(type, Settings, Effect.fnUntraced(function* ...))`     |
| A request                                       | `OutgoingHttp`: it has the proxy, the timeout, the redirect rule and the interruption |
| A failure with our own text                     | `yield* failWith(text, reply)`: only a text written in the code; an answer is `reply` |
| Our own text with a number of the answer        | `yield* failWithNumber(before, value, after, reply)`: both texts written in the code  |
| Our own text if the answer is hidden or empty   | `yield* failWithAnswer(text, reply, otherwise)`: `text` shows the answer              |
| A token that the service issued                 | `effect.pipe(hidingIssued(token))`: no error text has it                              |
| A call of a library                             | `tryDelivery((signal) => ...)`                                                        |
| Another status than 2xx that is no failure yet  | the option `isAccepted` of `OutgoingHttp`, see `google-chat.ts`                       |
| The address of a monitor, a template, our links | `addressOf`, `renderTemplate`, `linkTo` and `linkToApp` in `message.ts`               |

Never put a setting or an answer of a service into a text or a log line yourself, and never make a `DeliveryFailed`
yourself. `failWith`, `failDelivery` and `tryDelivery` clean the text with `notification-error.ts` before they make the
error. It has only that text, and not the error of the library as its cause. `failWith` shows its first argument as it
is, so a `string` or a template with a value does not compile. A template with a boolean does, because both of its texts
are known. Lint keeps `DeliveryError` and `DeliveryFailed` out of a provider. One exception: a provider whose old text
quotes parts of an answer (ClickSend, SerwerSMS) passes the whole text to `failDelivery`, which cleans it as text from
outside.

**A batch changes the structure, not the behaviour.** Per provider:

1. Read the old class. Every stored value that it can deliver today must pass the new `Schema`, also values of old
   versions and of imported databases: `null`, numbers as text, missing settings. Use `anySetting` for a value that is
   only passed on or checked for being set, and `textSetting` for one that is read as text. `textOr` reads an
   optional text with a default.
2. Write the new provider, delete the old class and change its line in `notification-provider-registry.ts`.
3. Run `bun scripts/notifications/compare-providers.ts <type>`. It sends messages with the old code (from a fixed
   commit) and the new code and compares the requests, their bytes and headers, and the errors. The result must be
   `0 different`. It also lists the values that only the new code refuses: each has to be one that could never work, for
   any message. A library may have a default for a wrong type, or make text of it. If you are not sure, use `anySetting`
   and pass the value on unchanged. It fails for a provider without a configuration. The configurations of providers
   that use the shared HTTP client are those of `contracts/providers.ts`. For another provider (Nostr, Apprise, Web
   push), add one to `otherConfigurations` in the script, and replace what its library uses to connect, as the script
   does with `createTransport` for SMTP: record in `sent` everything that would leave the process, and answer from there.
4. Run `bun scripts/notifications/change-conditions.ts <type>`. It changes every condition and lists the changes that no
   recording notices. If a stored setting can reach such a line, record that setting in `contracts/providers.ts`, and
   check the new recording against the old code first.
5. Run `bun run test:contracts`. The recordings stay as they are, with one exception: where they say
   `<unclear error of the engine>`, the provider misread an answer. Give it a clear text and update the recording.

6. Compare with the documentation of the service when a message counts as delivered. If the service can answer 2xx and
   still refuse it, fix it in a commit of its own, with its recording.

Any other wrong behaviour stays, with an issue of its own. A comment `Bug #...` next to the recording marks it.

A stop waits for the alerts of running checks, but at most 10 seconds from its start (`Notifications.endAtStop`). Then
every delivery fails with one text, which does not say that the message was lost: the service can have accepted it. A
delivery that would start later fails without a request. The end is an interruption, so a provider needs nothing for it
as long as it waits with `Effect.sleep`, sends with `OutgoingHttp` and gives the signal of `tryDelivery` to its library.
A library without a signal goes on until the process ends, but nobody waits for it.

## Modules we do not use

These need a decision in a PR that changes this list:

| Module                                                                   | Reason                                                                                                         |
| ------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------- |
| Package roots (`effect`, `@effect/platform-bun`)                         | Load everything, see Imports                                                                                   |
| `effect/ui`, `effect/reactivity`                                         | The frontend is Vue                                                                                            |
| `effect/cluster`, `effect/workflow`, `effect/workers`, `effect/eventlog` | One process, one SQLite database                                                                               |
| `effect/rpc`, `effect/http-api`, `effect/graphql`                        | MCP is the machine interface, and wire formats are fixed                                                       |
| `effect/ai`, `effect/chat`, `effect/cli`, `effect/devtools`              | No use in the product                                                                                          |
| `effect/persistence`                                                     | Durable state lives in our own tables                                                                          |
| `effect/sql`                                                             | [Our own service](#why-not-effectsql) owns the connection                                                      |
| `effect/http`                                                            | #116 decides about routes. Notifications use `OutgoingHttp`, a thin service on the HTTP client of the monitors |

## Checks

`bun run typecheck:effect` finds mistakes that compile, above all an effect that is created but never run. `scripts/verify`
runs it on all of `src/server`, because code that calls a service often does not import Effect, and on every other file
that imports Effect. It takes 35 to 40 s and runs next to the other checks. `bun check` does not load tsconfig plugins, so this uses the command of
`@effect/language-service`, which works with the TypeScript 6 dependency that `vue-tsc` already needs.

Upgrade `effect` and `@effect/platform-bun` together, to the same exact version.
