# Bun AOT production build

Linux x64, Ubuntu 26.04.1, Ryzen 5 5600 (6 cores, 12 threads), 30 GiB RAM. The original build used
`d625b2e5e6cb96577444cf099ab9348d1f6a8d13` and Bun 1.4.5+a7733435c. The new build on the same
application source uses that stable Bun for setup and Vite, then the locked @oven package
1.4.5-canary.20261201.1 (reports 1.4.6-canary.1+eb0ed8adb) for machine code. A control uses the new
compiler and flags with only `--aot` removed. Comparing with the original also includes changing
Bun, using the CLI and embedding the push examples.

| Median                             |    Original |     Control |         AOT | AOT vs original | AOT vs control |
| ---------------------------------- | ----------: | ----------: | ----------: | --------------: | -------------: |
| Ready (ms)                         |       67.99 |       62.27 |       42.38 |         −37.67% |        −31.94% |
| HTTP median (µs)                   |      102.29 |      103.74 |      104.88 |          +2.53% |         +1.09% |
| HTTP p95 (µs)                      |      150.10 |      152.40 |      150.38 |          +0.19% |         −1.33% |
| Requests/s                         |       9,824 |       9,737 |       9,672 |          −1.55% |         −0.66% |
| Server CPU (ms per 4,000 requests) |         245 |         250 |         220 |         −10.20% |        −12.00% |
| Idle RSS (MiB)                     |       66.60 |       47.37 |       60.04 |          −9.86% |        +26.76% |
| Peak RSS (MiB)                     |       83.60 |       65.34 |       70.78 |         −15.34% |         +8.33% |
| Executable (bytes)                 | 142,727,344 | 192,698,720 | 220,646,048 |         +54.59% |        +14.50% |
| Build wall time (s)                |      11.643 |           — |      22.169 |         +90.41% |              — |

[Raw samples](bun-aot-linux-x64.jsonl) use i = 0/1/2 for original/control/AOT. Drop warm-up round −1.
Twelve measured starts each, all six orderings twice, one process at a time. Each process gets a fresh
copy of the same SQLite template with update checks disabled. Ready means the first successful loopback
GET of /api/entry-page (2 ms retry delay). Idle RSS follows 250 ms later. After 200 warm-up requests,
4,000 sequential GETs alternate that API and / per start. All 144,000 measured requests returned 200
and byte-identical bodies per route. The client includes reading and comparing the body. Reported
percentiles are medians of per-run percentiles. Linux /proc supplies process CPU (10 ms ticks) and
RSS high-water mark including startup. Warm filesystem cache, shared host, no concurrent benchmark jobs.
Small differences may be noise. This measures a fresh dashboard and API, not sustained monitor scheduling.

## Reproduction

Use separate clean checkouts of the baseline and this change. Set D to the same empty disk-backed
scratch directory in both shells. Run `bun install --frozen-lockfile` in each. In the baseline checkout run
`time bun scripts/build/build-binary.ts --outfile="$D/base"`. In the new checkout run

```bash
time bun scripts/build/build-binary.ts --outfile="$D/final"
scripts/build/compiler/node_modules/@oven/bun-linux-x64/bin/bun build --compile \
  --target=bun-linux-x64 --outfile "$D/control" --format=esm --splitting \
  --external 'chromium-bidi/*' --external deasync --define 'process.env.NODE_ENV="production"' \
  --asset src/server/assets/push-examples --minify --sourcemap=linked src/server/server.ts
bun scripts/build/smoke-aot.ts "$D/final"
bun scripts/benchmark/aot.ts "$D/base" "$D/control" "$D/final"
```

Build timings include template, frontend and executable, with warm caches after initial builds.
Order and wall seconds were AOT 26.002, original 11.903, original 11.643, AOT 22.103, AOT 22.169,
original 11.350. Only the executable counts towards size. Remove scratch outputs after testing.

## Platform coverage

Linux x64 glibc and Alpine musl both loaded an AOT image (61,505,832 machine-code bytes) and passed
the isolated loopback smoke test. Linux arm64, both macOS targets and Windows x64 need their native
runners. The release job checks the image and HTTP response before upload. All five cross-target
probes on glibc x64 were rejected by the compiler. There is no application container distribution.

Both original and AOT passed all 22 assertions of the copied standalone Chromium test without
node_modules. The host lacked a system browser. For the auto-detection phase, expose the cached
Chrome for Testing 149.0.7827.55 as /snap/bin/chromium in a private mount namespace, outside PATH.
Without an auto-detected browser both builds timed out after resetting the configured path.
Run the following inside that environment with the path to the executable under test.

```bash
IGLO_MONITOR_BINARY="$D/final" IGLO_MONITOR_STANDALONE_BINARY=1 \
  IGLO_MONITOR_REAL_BROWSER_CHROME=/snap/bin/chromium \
  bun test ./test/backend-test/monitor-lifecycle.test.ts --test-name-pattern "copied standalone binary"
```
