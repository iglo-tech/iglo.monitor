# <img src="public/icon.svg" width="36" height="36" align="center" alt=""> iglo.monitor

**iglo.monitor is a lightweight, self-hosted monitoring application for websites, APIs, networks, and services.**

Canonical repository: [iglo-tech/iglo.monitor](https://github.com/iglo-tech/iglo.monitor). The default branch is `main`.

It provides the familiar essentials of an uptime monitor—scheduled checks, history, notifications, maintenance windows—while being built around a smaller and more maintainable architecture.

> iglo.monitor is under active development. Expect breaking changes until the first stable release.

## What it offers

- HTTP, TCP, ping, DNS, certificate, database, and other service monitors
- uptime history, response times, and operational dashboards
- notification integrations and configurable alerting
- maintenance windows
- SQLite storage with no external database server
- a single executable for deployment

## Why iglo.monitor?

Uptime Kuma is an excellent product, but its codebase has accumulated tightly coupled modules, hidden global state, broad compatibility layers, oversized dependency graphs, and weak internal boundaries. Those problems make the application harder to understand, change, test, and keep lightweight.

iglo.monitor keeps the useful product ideas and rebuilds the internals around explicit ownership, focused modules, direct dependencies, and a deliberately narrow platform.

Read [Why iglo.monitor exists](docs/why-iglo-monitor.md) for the full architectural rationale.

## Run

Production binaries are available only for Linux. Download the file matching your host from [Releases](https://github.com/iglo-tech/iglo.monitor/releases).

| Architecture | libc          | Executable                    |
| ------------ | ------------- | ----------------------------- |
| x64          | glibc         | `iglo.monitor-linux-x64`      |
| arm64        | glibc         | `iglo.monitor-linux-arm64`    |
| x64          | musl (Alpine) | `iglo.monitor-linux-x64-musl` |

Download `checksums-sha256.txt` from the same release. For x64 with glibc, verify and run the binary as follows.

```bash
grep '  iglo[.]monitor-linux-x64$' checksums-sha256.txt | sha256sum -c -
chmod +x iglo.monitor-linux-x64
./iglo.monitor-linux-x64
```

Open `http://localhost:3001` to complete setup.

```text
--port=3001
--host=0.0.0.0
--data-dir=/path/to/data
```

Application data is stored in `./data` by default. Real-browser monitors also require Chrome or Chromium on the host.

See [Operations](docs/operations.md) for reverse proxies, maintenance, API keys, and password recovery.

## Develop

Use Bun 1.4 or newer:

```bash
git clone https://github.com/iglo-tech/iglo.monitor.git
cd iglo.monitor
bun install --frozen-lockfile
bun run hooks:install
bun run dev
```

Run `bun run build` on a supported Linux host to produce the local `iglo.monitor` executable. AOT builds require the matching architecture and libc. Pushing a `v*` tag builds all three Linux binaries on native runners.

## Migrate from Uptime Kuma

iglo.monitor can migrate a copy of an existing Uptime Kuma SQLite data directory.

1. Stop Uptime Kuma.
2. Back up and copy its data directory, including `kuma.db`, `upload/`, and `screenshots/` when present.
3. Start iglo.monitor with `--data-dir` pointing to the copy; the SQLite importer detects and upgrades it automatically.

Never run both applications against the same database. Migration support is still evolving, so keep the original backup.

Notification repeat settings now belong to each notification provider. The upgrade multiplies the old failed-check count by the monitor check interval (60 seconds if missing or invalid) and rounds up to whole minutes, with a minimum of one minute for positive counts. If monitors share a provider, it uses the longest converted interval, unless any linked monitor had repeats off (0 or unset), in which case repeats stay off for that provider. Review the result in the notification setup dialog.

## Credits

iglo.monitor is maintained under [iglo.tech](https://iglo.tech).

iglo.monitor is derived from [Uptime Kuma](https://github.com/louislam/uptime-kuma), created by [Louis Lam](https://github.com/louislam) and its contributors. Their work established the product, integrations, translations, and user experience that made this rewrite possible.

iglo.monitor is an independent project and is not affiliated with or supported by Uptime Kuma. The original attribution is retained under the [MIT license](LICENSE).
