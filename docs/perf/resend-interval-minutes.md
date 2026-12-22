# Notification resend cadence on Bun 1.5.0

Compared main at `2996947d` with the rebased PR #71 candidate on the same Linux host using Bun 1.5.0 (`9749a871a`). Six fresh-process runs alternated main and candidate. Each run warmed up for 250 requests and measured for 10 seconds, for 60 seconds of total sampling.

Each checkout generated a SQLite template. Each run made a fresh disk-backed copy and seeded one push monitor, one attached webhook, and an existing DOWN heartbeat. A single client submitted sequential DOWN heartbeats through `handleApiRequest`, exercising the actual heartbeat data plane, SQLite store, and notification eligibility path. Repeats were disabled on both revisions so the benchmark sent no external requests. The candidate checks the attached provider's repeat settings on each continued DOWN heartbeat. This measures the no-delivery push path and excludes provider delivery and migration time.

| Run | Revision  | Requests/s | Median (ms) | p95 (ms) | Final RSS (MiB) |
| --- | --------- | ---------: | ----------: | -------: | --------------: |
| 1   | Main      |      152.2 |        6.09 |     9.51 |            68.5 |
| 2   | Candidate |      147.8 |        6.09 |     9.52 |            68.8 |
| 3   | Main      |      115.8 |        8.19 |    12.30 |            65.5 |
| 4   | Candidate |      104.7 |        8.96 |    15.41 |            65.9 |
| 5   | Main      |       88.3 |       10.75 |    18.00 |            64.0 |
| 6   | Candidate |       98.1 |        9.49 |    16.13 |            65.9 |

The candidate handled about 117 requests/s on average versus 119 on main. The paired differences changed direction, and the 2% average difference was within the observed variation on the shared host. Median and tail latency also varied substantially between runs. This sample does not resolve the cost of the new lookup independently of host load.

## Scheduled repeat timing after review

Ran the real monitor scheduler and SQLite heartbeat path with a controlled clock on Bun 1.5.0. Each case started with a DOWN notification, then advanced the clock through the scheduler's callbacks. A delivery stub advanced the clock by the indicated latency. The check scheduled for 60 seconds ran 40 ms early to exercise timer jitter. Main at `c4d80625` used failed-check counts chosen to target one minute. Both PR revisions used a one-minute provider setting.

| Check interval | Simulated delivery | Main first repeat | Original PR first repeat | Revised PR first repeat |
| -------------- | -----------------: | ----------------: | -----------------------: | ----------------------: |
| 60 s           |              25 ms |          59.960 s |                119.960 s |                59.960 s |
| 20 s           |              25 ms |          59.960 s |                 79.960 s |                59.960 s |
| 10 s           |             300 ms |          59.960 s |                 69.960 s |                59.960 s |

The revised scheduler uses the heartbeat's check time for the attempt and allows 100 ms of early jitter on scheduled checks for non-push monitors. Both incoming pushes and the server’s missed-heartbeat checks for push monitors allow up to five seconds of early jitter so a slightly early push does not wait a full extra heartbeat. Every repeat requires a matched provider link when persisting its attempt. The separate throughput sample above measured the first rebased candidate before this review fix.
