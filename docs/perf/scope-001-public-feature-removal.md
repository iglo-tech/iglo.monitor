# SCOPE-001 public feature removal

Both builds used the same Linux x86-64 glibc host, Bun 1.5.0 for setup and Vite, and the repository's pinned AOT compiler (`eb0ed8adb`). Before is the untouched `origin/main` checkout at `8bd044d4`. After is the SCOPE-001 change.

| Measurement                                                  |      Before |       After |              Change |
| ------------------------------------------------------------ | ----------: | ----------: | ------------------: |
| Compiled executable (bytes)                                  | 224,815,776 | 222,538,400 | −2,277,376 (−1.01%) |
| Median startup RSS (KiB)                                     |      63,856 |      62,480 |     −1,376 (−2.15%) |
| Tracked JS, TS, and Vue files with a `@ts-nocheck` directive |         311 |         294 |                 −17 |
| Of those, files under `src/`                                 |         232 |         222 |                 −10 |

Five fresh-data RSS samples before were 64,052, 64,092, 63,500, 63,552, and 63,856 KiB. After samples were 62,480, 62,452, 62,380, 62,560, and 62,508 KiB. The existing harness uses loopback HTTP readiness at `/`, waits one second, and reads RSS with `ps`. These starts use empty databases and measure idle startup on this host.

Run these commands at each revision with locked dependencies installed.

```sh
bun run build
stat -c %s iglo.monitor
bun scripts/benchmark/startup-memory.ts --variant=compiled-binary --trials=5 --outfile="$TMPDIR/scope-001-rss.json"
git grep -l -E '^[[:space:]]*//[[:space:]]*@ts-nocheck([[:space:]]|$)' -- '*.ts' '*.vue' '*.js' | wc -l
git grep -l -E '^[[:space:]]*//[[:space:]]*@ts-nocheck([[:space:]]|$)' -- src | wc -l
```
