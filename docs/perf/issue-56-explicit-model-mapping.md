# Explicit SQLite model mapping measurements

PR #67 replaces the global model registry with an immutable model mapping owned by each `SQLiteStore`.
These numbers replace the earlier Bun 1.3.14 report for the same change.

## Method

- Bun 1.5.0 with the pinned AOT compiler, shared 12-thread Linux x64 host. Base `baedc3dd`, branch code `b5485607`. Each binary was built with `bun run build` in its own checkout.
- 24 rounds. Each round started the base, the branch, and a second copy of the base as a control, in rotating order. Every start used a fresh data directory and a free loopback port.
- Readiness is the time from spawn to the first successful `GET /`, polled every 2 ms. RSS is read from `/proc/<pid>/status` one second later.
- The rounds held the local verification lock. One-minute load ranged from 9.0 to 15.1.
- Confidence intervals are 95% bootstrap intervals of the median paired difference.
- [Raw measurements](./issue-56-explicit-model-mapping-startup.ndjson).

RSS of this binary depends on how its file sits in the page cache. Byte-identical copies of one binary measured from
about 55 MB to 77 MB. A first run with one file per revision showed the branch 9 MB lower for that reason, and it was
discarded. Its data and the data behind the 55–77 MB range are not committed. The reported run cycles through six fresh
copies per series, with the copy order alternated.

This run does not use `scripts/benchmark/startup-memory.ts`, the harness that #56 names. That harness measures only the
binary in its own checkout, so it cannot interleave the base, the branch and a control, or rotate copies of a binary. It
also polls readiness every 50 ms. The command was:

```sh
flock <verification lock> bun perf.ts <directory with m1..m6, b1..b6 and a1..a6> docs/perf/issue-56-explicit-model-mapping-startup.ndjson 24
```

`m` and `a` are copies of the base binary and `b` are copies of the branch binary.

<details>
<summary><code>perf.ts</code></summary>

```ts
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
const [dir0, out, pairs] = process.argv.slice(2);
const rows = [];
for (let pair = 1; pair <= Number(pairs); pair++) {
    const copy = ((pair - 1) % 6) + 1;
    const trio = [
        ["main", `${dir0}/m${copy}`],
        ["branch", `${dir0}/b${copy}`],
        ["control", `${dir0}/a${copy}`],
    ];
    const order = [0, 1, 2].map((i) => trio[(i + pair) % 3]);
    if (pair % 2) order.reverse();
    for (const [revision, binary] of order) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-startup-"));
        const probe = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data() {} } });
        const port = probe.port;
        probe.stop(true);
        const load1 = Number(os.loadavg()[0].toFixed(2));
        const start = performance.now();
        const child = Bun.spawn([binary, "--host=127.0.0.1", `--port=${port}`, `--data-dir=${dir}`], {
            stdout: "ignore",
            stderr: "ignore",
        });
        let ready = false;
        while (!ready && performance.now() - start < 30_000) {
            ready = await fetch(`http://127.0.0.1:${port}/`).then(
                (r) => r.ok,
                () => false
            );
            if (!ready) await Bun.sleep(2);
        }
        const readinessMs = Number((performance.now() - start).toFixed(1));
        await Bun.sleep(1000);
        const status = fs.readFileSync(`/proc/${child.pid}/status`, "utf8");
        const field = (name) => Number(status.match(new RegExp(`${name}:\\s+(\\d+)`))[1]);
        rows.push({
            pair,
            copy,
            revision,
            ready,
            readinessMs,
            rssKb: field("VmRSS"),
            rssAnonKb: field("RssAnon"),
            peakRssKb: field("VmHWM"),
            load1,
        });
        child.kill("SIGKILL");
        await child.exited;
        fs.rmSync(dir, { recursive: true });
    }
}
fs.writeFileSync(out, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
const med = (v) => {
    const s = [...v].sort((a, b) => a - b),
        m = s.length >> 1;
    return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
};
for (const k of ["readinessMs", "rssKb", "rssAnonKb", "load1"])
    for (const other of ["branch", "control"]) {
        const g = (r) => rows.filter((x) => x.revision === r).map((x) => x[k]);
        const m = g("main"),
            b = g(other);
        const d = m.map((x, i) => b[i] - x);
        const boot = Array.from({ length: 5000 }, () => med(d.map(() => d[Math.floor(Math.random() * d.length)]))).sort(
            (a, b) => a - b
        );
        console.log(
            JSON.stringify({
                k,
                other,
                main: [med(m), Math.min(...m), Math.max(...m)],
                val: [med(b), Math.min(...b), Math.max(...b)],
                diff: [med(d), Math.min(...d), Math.max(...d)],
                ci95: [boot[125], boot[4875]],
                higher: d.filter((x) => x > 0).length,
            })
        );
    }
console.log(
    "all ready:",
    rows.every((r) => r.ready),
    "n",
    rows.length
);
```

</details>

## Compiled startup

| Metric            | Base, median (min–max) | Branch, median (min–max) | Control, median (min–max) |
| ----------------- | ---------------------: | -----------------------: | ------------------------: |
| Readiness, ms     |      64.7 (47.5–219.1) |        59.4 (42.3–203.9) |         59.9 (48.0–204.1) |
| RSS, KB           | 57,370 (55,788–57,656) |   56,912 (55,580–57,076) |    57,296 (56,140–57,616) |
| Anonymous RSS, KB |    6,980 (6,944–7,036) |      7,022 (6,984–7,056) |       6,978 (6,924–7,056) |

| Paired difference from base | Branch, median (95% interval) | Control, median (95% interval) |
| --------------------------- | ----------------------------: | -----------------------------: |
| Readiness, ms               |           -3.4 (-5.8 to +2.9) |            -2.9 (-4.7 to +2.2) |
| RSS, KB                     |           -460 (-596 to -352) |               -48 (-84 to +40) |
| Anonymous RSS, KB           |              +40 (+28 to +54) |                  0 (-8 to +12) |

Readiness does not differ measurably. Total RSS does not regress. Anonymous memory is about 40 KB higher, which the
control does not show, so it is probably real. It is less than 0.1% of total RSS.

## Bundle closure

`Bun.build` of `src/server/server.ts` with `target: "bun"`, `splitting`, `minify`, linked source maps, and `metafile`:

| Closure      |       Base |     Branch |  Delta |
| ------------ | ---------: | ---------: | -----: |
| Inputs       |      2,734 |      2,734 |      0 |
| Input bytes  | 23,132,852 | 23,134,861 | +2,009 |
| Outputs      |        185 |        185 |      0 |
| Output bytes | 11,544,070 | 11,543,684 |   -386 |

`bean-model.ts`, `sqlite-core.ts` and `model-registry.ts` are replaced by `sqlite-model.ts`, `sqlite-store.ts` and
`sqlite-model-hydration.ts`.

The table covers the whole server bundle, not only the modules that create models.

## Migration 004

Migration 004 was added after the measurements above. It runs once, on the first start after an upgrade, and a new
database is created at version 4, so the startup numbers were not repeated. It was measured on synthetic version 3
databases without `heartbeat.response`, on disk, with Bun 1.5.0 from source: seven copies per size, one-minute load up
to 25. The time is the whole `SQLiteStore.connect` call.

| Heartbeat rows | File size | Start that applies 004, median (min–max) | Next start, median (min–max) |
| -------------: | --------: | ---------------------------------------: | ---------------------------: |
|          1,000 |    < 1 MB |                      31.4 ms (26.4–40.4) |             0.9 ms (0.8–1.0) |
|      2,000,000 |    258 MB |                      41.1 ms (35.7–47.1) |             0.7 ms (0.7–0.8) |

SQLite adds these columns without rewriting the table. Row counts and column sums were the same before and after.
Importing an Uptime Kuma 2.0.0 database with 5,000,000 heartbeats (894 MB) through migrations 001–004 took 3.1 s in one
run, almost all of it in 001 and 003.
