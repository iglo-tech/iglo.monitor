# Stage F typecheck gate timing

Measured on Linux with Bun 1.5.0 on the shared development host. Wall time
varied with host load.

| Measurement                                                                    | Before FND-001 | With FND-001 |
| ------------------------------------------------------------------------------ | -------------: | -----------: |
| Pre-commit on a staged TypeScript file, median of three paired runs under load |         1.28 s |       5.27 s |
| Strictness ratchet in the locked pre-push run                                  |       No check |         11 s |

The standalone two-project Bun typecheck took 0.89 s under lighter load. The
locked pre-push run with the ratchet, including the frontend and binary builds
and the backend, browser, binary, and rate-limit tests, passed in 150 s.
`vue-tsc` is the dominant cost of the new check. The gate runs it without an
incremental cache, so earlier build data cannot suppress diagnostics.

To measure the hook, stage the same small TypeScript edit in a scratch clone and
time the old and new pre-commit hooks in alternation. To measure verification
under the shared-host lock, time `scripts/verify --full` before and after the
change and read the ratchet step's elapsed time from the output.
