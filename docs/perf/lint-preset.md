# Lint time with the Cloudflare preset (#105)

oxlint runs in the pre-commit hook, so its time matters. Measured on a shared 12-core Linux x64 host with Bun 1.5.0
and oxlint 1.98.0, at a load average of about 14. Old and new runs were interleaved, 15 runs each, with
`bun node_modules/.bin/oxlint`.

| Run                          | Old `.oxlintrc.json`, median (min–max) | Preset with `tsrs`, median (min–max) |
| ---------------------------- | -------------------------------------: | -----------------------------------: |
| Whole repository             |                         40 ms (36–114) |                    570 ms (534–1956) |
| One file, `server/server.ts` |                          24 ms (21–64) |                     186 ms (175–534) |

The preset is about half a second slower on the whole repository, mostly from building type information. It is still
small next to the rest of the pre-commit hook. `tsrs` adds about 44 MB to `node_modules` on Linux x64. Nothing changes
in the compiled binary: both packages are development dependencies.

The hook now calls `bun run oxlint`, which `tsrs` needs on a host without Node. On one file it measured the same as the
direct call (median 180 ms against 189 ms, 15 interleaved runs).
