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

## Result

- A check costs 0.11 to 0.34 ms more CPU time and takes 0.04 to 0.21 ms longer. For
  Redis, MongoDB and SQL Server the ranges of the two sides overlap, for PostgreSQL and MySQL they do not.
- At 100 database monitors with a check every 60 seconds, that is less than 0.1% of one core.
- The process uses 4 to 6 MiB more after 1,200 checks of one type. The runs do not show how that adds up when a server
  has monitors of several types.
