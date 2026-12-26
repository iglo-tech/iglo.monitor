# Monitor types in Effect (#113): cost of a check

The cost of the types rewritten so far, measured on a few typical ones. Before is `7055c14eb`, the commit before the
first type of #113 moved (#609). After is `1c8899a80`. The check of this pull request (Docker and push out of
`monitor-check.ts`) is not in "after".

## One check

One process runs one type again and again against a stand-in on loopback. Before calls the old class (for ping, the
old function) directly. After calls the prepared Effect check, which also decodes the settings. 5 alternating rounds;
medians. CPU includes the `ping` program.

| Type      | CPU before (ms) | CPU after (ms) | Duration before (ms) | Duration after (ms) |
| --------- | --------------: | -------------: | -------------------: | ------------------: |
| ping      |            1.20 |           1.30 |                 1.11 |                1.14 |
| port      |            0.09 |           0.15 |                0.063 |               0.090 |
| dns       |            0.07 |           0.14 |                0.080 |               0.124 |
| snmp      |            0.19 |           0.30 |                0.159 |               0.196 |
| websocket |            0.08 |           0.17 |                0.133 |               0.182 |

- **A check of a light type costs 0.06 to 0.11 ms more CPU**, 1.6 to 2.1 times as much as before for the check alone.
  A whole check in the server, with its database work, was about 0.9 ms
  ([the check of a monitor](effect-runtime.md#the-check-of-a-monitor-112)).
- **Running through Effect is part of the change, not an artefact of the script.** Before #609 the server called the
  check of a class directly. Now it runs each rewritten type with `runPromise`, as "after" does here.
- **It is not the CPU figure of the [budget](effect-runtime.md#budget-for-stage-f)**, which is for 50 monitors with a
  1 s interval. Taken at face value, 50 of the light checks each second would add 0.3 to 0.55% of a core, a good part
  of the 0.5% that the budget allows for all of Stage F. The scheduler run of `compiled-pairs.ts` uses HTTP monitors,
  which are not rewritten yet, so it has to be measured when they are.
- The duration that a monitor shows grows by less than 0.05 ms.

## The executable and the idle server

`compiled-pairs.ts startup`, 8 rounds, no monitors, with "before" a second time as the control.

| Metric (median)              | Before      | After       | Paired difference (95% interval) | Control difference  |
| ---------------------------- | ----------- | ----------- | -------------------------------- | ------------------- |
| Executable (bytes)           | 218,823,328 | 218,696,352 | −126,976                         | 0                   |
| Ready (ms)                   | 49.1        | 50.0        | +0.6 (−0.7 to +1.4)              | +0.3 (−1.6 to +1.9) |
| Idle RSS (KiB)               | 63,558      | 64,388      | +748 (+644 to +952)              | −96 (−388 to +360)  |
| Idle, anonymous memory (KiB) | 10,432      | 10,592      | +160 (+140 to +216)              | +16 (−4 to +40)     |

- **The executable is far inside the budget, idle memory is not.** The [budget](effect-runtime.md#budget-for-stage-f)
  is for all of Stage F, not for this step. Against its base of 6.5 MiB with a hard limit of +4 MiB, idle anonymous
  memory may reach 10.5 MiB, and "after" has 10.34 MiB (before: 10.19 MiB). Idle RSS has 62.9 MiB of 64.9 MiB.
- These runs are not on the base of the gate, which measures against `52750c2d` in one run, so this is not its figure.
- "After" also has the other changes on `main` between the two commits.

## Method

Linux x64, Ryzen 5 5600 (6 cores, 12 threads), Bun 1.5.0, run alone on the host. Executables from `bun run build`. For
one check: each process warms up with 200 checks and measures 1,000, ten at a time (ping: 50 and 200); CPU is read
from `/proc/self/stat`, and the duration is the median of 50 more checks, one at a time. The DNS and SNMP stand-ins
answer over UDP. The memory of those processes is not listed, because it mostly shows which modules each side of the
script imports. The script for one check and its single runs were not kept, so that table cannot be repeated from the
repository. Raw data of the start: [startup](monitor-types-effect-startup.ndjson).
