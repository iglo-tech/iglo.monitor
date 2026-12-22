# Core HTTP monitor extraction: startup performance (#98, PR #66)

The `http`, `keyword` and `json-query` check, its transport helpers and the OAuth token refresh move out of
`src/server/model/monitor.ts` into `src/server/monitor-http.ts`, which `Monitor` imports on first use. The import
happens before the check starts its clock, so neither the configured timeout nor the heartbeat ping includes it.

## Setup

- Bun `1.5.0` (Linux x64, 12 cores), a shared host with other work running.
- Baseline: `main` at `506520ae`. After: the same commit plus this change.
- Both executables were built with `bun run build` (`--compile --aot`).

## Eager import closure

`Bun.build` with code splitting, following every import that is not dynamic from each entry point. Bytes are the
unminified output of that closure.

| Entry point                   | `main`                            | branch                            | Delta              |
| ----------------------------- | --------------------------------- | --------------------------------- | ------------------ |
| `src/server/model/monitor.ts` | 2 outputs, 27 inputs, 130,924 B   | 2 outputs, 25 inputs, 115,370 B   | -15,554 B (-11.9%) |
| `src/server/server.ts`        | 17 outputs, 101 inputs, 492,726 B | 17 outputs, 100 inputs, 480,799 B | -11,927 B (-2.4%)  |

`oauth-client-credentials.ts` leaves both closures. `proxy-validation.ts` leaves the monitor closure and stays in the
server closure, which imports it elsewhere. `http-client.ts` and `http-utils.ts` stay eager because the Docker check in
`monitor.ts` and other server code use them.

## Compiled startup

`runTrial` from `scripts/benchmark/startup-memory.ts` on each executable with an empty data directory: readiness is the
first successful `GET /`, RSS is read after a 1 s warm-up. 20 pairs, alternating which side runs first, while holding the
verify lock. Load average fell from 16 to 11 during the run.
Raw rows: [issue-98-core-http-monitor-startup.ndjson](./issue-98-core-http-monitor-startup.ndjson).

| Revision | Readiness median (min–max) | Ready RSS median (min–max) | Forced kills |
| -------- | -------------------------- | -------------------------- | ------------ |
| `main`   | 101 ms (51–106)            | 63,134 KB (62,688–63,328)  | 0 of 20      |
| branch   | 101 ms (51–104)            | 62,028 KB (61,784–62,136)  | 0 of 20      |

Paired difference, branch minus `main`: readiness median 0 ms (-52 to +51); RSS median -1,130 KB (-1,328 to -588).

## Reading

- Readiness shows no difference. Its two clusters near 50 and 100 ms come from the 50 ms polling step.
- RSS at idle startup was lower on the branch in all 20 pairs, by about 1.8%. The cause of a difference this much larger
  than the deferred source is not isolated; the layout of the compiled image may contribute.
- The saving applies to a server that has not yet run an HTTP check. The first one loads the module. RSS with HTTP
  monitors running was not measured, and neither was any other host or architecture.
