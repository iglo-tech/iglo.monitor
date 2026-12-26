# Database checks in Effect: cost of a check (#113)

What moving the checks of the database types into Effect costs.

Before is `c3b872ce`, with the old classes. After is `f2c9d27f` for PostgreSQL, Redis and MongoDB, and `c31b9d4d` for
SQL Server and MySQL. Oracle was not measured, because the tests have no local stand-in for it.

## Method

Each run is a Bun process from source that checks a stand-in from the contract tests on the same host. A check opens
its connection, asks and closes it. The process runs 200 checks to warm up, then 1,000 measured ones, ten at a time.
Both sides load Effect first, as the server does. The table has the median of five runs, with the lowest and highest,
on a shared 12-core host. No other tests or builds ran at the time, but type checks may have. The sides took turns.

| Check      | CPU before (ms)  | CPU after (ms)   | Time before (ms) | Time after (ms)  | RSS before (MiB) | RSS after (MiB)  |
| ---------- | ---------------- | ---------------- | ---------------- | ---------------- | ---------------- | ---------------- |
| PostgreSQL | 0.21 (0.19–0.24) | 0.33 (0.30–0.45) | 0.15 (0.13–0.17) | 0.20 (0.18–0.36) | 62.6 (61.3–62.9) | 66.6 (66.0–66.9) |
| Redis      | 0.25 (0.23–0.38) | 0.41 (0.32–0.44) | 0.20 (0.18–0.41) | 0.28 (0.23–0.36) | 67.2 (66.5–67.9) | 72.5 (71.6–72.9) |
| MongoDB    | 0.92 (0.90–1.24) | 1.26 (1.08–1.44) | 0.66 (0.62–0.95) | 0.87 (0.72–1.21) | 93.0 (92.9–93.7) | 98.0 (96.7–99.4) |
| SQL Server | 1.05 (0.99–1.28) | 1.23 (1.22–1.26) | 0.78 (0.74–1.10) | 0.87 (0.85–0.87) | 93.9 (93.5–95.5) | 99.5 (98.4–99.8) |
| MySQL      | 0.24 (0.23–0.25) | 0.35 (0.33–0.38) | 0.15 (0.14–0.15) | 0.19 (0.18–0.21) | 72.4 (71.8–72.9) | 76.2 (75.7–76.5) |

## How it develops

A second run went on to 8,000 checks for three types, and to 40,000 for Redis. Three alternating rounds, median. No
other test or build of this project ran, but the load of the host was 11 to 13, so other work did. Both sides start each
check with `runPromise` here, which costs 1 to 3 µs of the "before".

| CPU of a check (ms) | Redis       | PostgreSQL  | MySQL       |
| ------------------- | ----------- | ----------- | ----------- |
| the first 200       | 0.72 → 1.30 | 0.65 → 1.08 | 0.68 → 1.28 |
| 201 to 1,200        | 0.35 → 0.41 | 0.24 → 0.39 | 0.29 → 0.44 |
| 4,001 to 8,000      | 0.28 → 0.33 | 0.18 → 0.25 | 0.20 → 0.27 |

The differences are of the exact values, so they can be 0.1 off the rounded ones.

| Anonymous memory (MiB) | Before | After | Difference |
| ---------------------- | ------ | ----- | ---------- |
| Redis, 200 checks      | 31.2   | 34.2  | +3.0       |
| Redis, 8,000           | 39.6   | 42.8  | +3.2       |
| PostgreSQL, 8,000      | 33.4   | 38.7  | +5.3       |
| MySQL, 8,000           | 39.3   | 42.2  | +2.8       |
| Redis, 16,000 (1 run)  | 41.0   | 46.1  | +5.1       |
| Redis, 40,000 (1 run)  | 41.1   | 45.4  | +4.3       |

## Where the CPU time goes

The parts alone, without a server or a driver, in µs per run:

| Part                                                    | First 1,000 | After 12,000 |
| ------------------------------------------------------- | ----------- | ------------ |
| `runPromise` of a value                                 | 3.4         | 0.8          |
| Reading the settings                                    | 7.3         | 1.7          |
| `prepareCheck` with an empty check (settings and scope) | 15.4        | 2.3          |
| Two calls of a driver                                   | 9.3         | 1.4          |
| Two calls of a driver with one time limit               | 35.7        | 3.9          |
| `prepareCheck` and `withConnection`                     | 35.6        | 11.5         |

A CPU profile of 8,000 PostgreSQL checks, taken while other work ran, shows the same: 71 µs per check in functions of
Effect, against 11 µs before. They are spread over many small functions. The driver and the sockets cost the same.

## Result

- **A check costs clearly more than the 10% that the [budget](effect-runtime.md#budget-for-stage-f) allows for CPU:** 17%
  (SQL Server) to 64% (Redis) over the 1,000 checks after the first 200, and 18% (Redis) to 39% (PostgreSQL) after
  4,000.
- **That is not yet the figure of the budget,** which is for a whole server with 50 monitors and a 1 s interval. 50 checks
  each second would add about 0.3% of a core for the three types that were measured warm, and up to 1.7% for MongoDB in
  the first table. The budget allows 0.5% for all of Stage F. A server run with these types is still missing.
- **Much of the difference is warm-up.** After 4,000 checks it is 0.05 to 0.07 ms per check for Redis, PostgreSQL and
  MySQL. MongoDB and SQL Server were not measured that far.
- **No single part stands out as a cheap saving.** Keeping the settings that were read would save about 2 µs per check.
  Of the parts, the time limit costs the most at first, and `withConnection` sets two of them, but once warm that is a few
  µs, too.
- **Memory seems to level off for Redis.** In one run it was about the same after 16,000 and 40,000 checks on both sides,
  4 to 5 MiB apart. The other types were measured only up to 8,000. This is a small process with one type.
  The budget of +4 MiB is for the anonymous memory of an idle server, so these numbers neither meet nor break it.
