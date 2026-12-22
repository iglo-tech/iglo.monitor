# Socket handler extraction startup measurements

PR #68 moves auth and setup, monitors and tags, settings, and notifications into injected socket handlers.
The startup path imports the modules. Each connection registers the same 77 events in the same order as the base.

## Method

- Bun 1.5.0 on a shared Linux x64 host. Base `506520ae` and PR code `390ddf0d` ran in the same checkout with the same frontend build, dependencies, and SQLite template.
- `bun scripts/benchmark/startup-memory.ts --variant=source-backend --trials=3` starts the source server with a fresh data directory and a free loopback port per trial. Readiness is the first successful HTTP probe. External RSS is sampled after a one-second warm-up.
- Five pairs, alternating which revision ran first, with three trials per revision in each pair. The runs held the same lock as the local verification gate.
- [Raw measurements](./issue-100-socket-handlers-startup.ndjson).

## Results

| Revision             | Readiness in ms, median (min–max) | Ready RSS in KB, median (min–max) | Forced kills |
| -------------------- | --------------------------------: | --------------------------------: | -----------: |
| `main` (`506520ae`)  |                     156 (105–333) |            49,484 (48,920–51,564) |      0 of 15 |
| PR code (`390ddf0d`) |                     206 (102–271) |            49,916 (49,324–51,676) |      0 of 15 |

The branch-minus-base difference between overall medians was +50 ms and +432 KB.
Within pairs, the differences between medians ranged from -72 to +50 ms for readiness
and +88 to +2,204 KB for RSS. The branch median RSS was higher in all five pairs. The per-trial ranges overlap for
both measures. The shared-host spread and the readiness polling interval limit what these runs can establish about
the change.
