# SCOPE-001 public feature removal

Both builds used the same Linux x86-64 glibc host, Bun 1.5.0 for setup and Vite, and the repository's pinned AOT compiler (`eb0ed8adb`). Before is the untouched `origin/main` checkout at `8bd044d4`. After is the SCOPE-001 change.

| Measurement                                                  |      Before |       After |              Change |
| ------------------------------------------------------------ | ----------: | ----------: | ------------------: |
| Compiled executable (bytes)                                  | 224,815,776 | 222,603,936 | −2,211,840 (−0.98%) |
| Median startup RSS (KiB)                                     |      63,856 |      64,792 |       +936 (+1.47%) |
| Tracked JS, TS, and Vue files with a `@ts-nocheck` directive |         311 |         292 |                 −19 |
| Of those, files under `src/`                                 |         232 |         220 |                 −12 |

Five fresh-data RSS samples before were 64,052, 64,092, 63,500, 63,552, and 63,856 KiB. After samples were 64,312, 65,044, 64,792, 65,104, and 64,364 KiB. The existing harness uses loopback HTTP readiness at `/`, waits one second, and reads RSS with `ps`. These starts use empty databases and measure idle startup on this host. The initial PR head measured 62,480 KiB median, so the review rerun did not reproduce the earlier RSS decrease.

Run these commands at each revision with locked dependencies installed.

```sh
bun run build
stat -c %s iglo.monitor
bun scripts/benchmark/startup-memory.ts --variant=compiled-binary --trials=5 --outfile="$TMPDIR/scope-001-rss.json"
git grep -l -E '^[[:space:]]*//[[:space:]]*@ts-nocheck([[:space:]]|$)' -- '*.ts' '*.vue' '*.js' | wc -l
git grep -l -E '^[[:space:]]*//[[:space:]]*@ts-nocheck([[:space:]]|$)' -- src | wc -l
```
