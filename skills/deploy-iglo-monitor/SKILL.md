---
name: deploy-iglo-monitor
description: Deploy an already-published iglo.monitor GitHub Release to the local systemd instance with architecture detection, checksum verification, remote smoke testing, health checks, and automatic rollback using a temporary binary copy. Use when installing, upgrading, redeploying, or rolling back iglo.monitor on the known SSH host or another explicitly supplied server.
---

# Deploy iglo.monitor

Deploy only an existing, successful GitHub Release. Do not change versions, create commits or tags, publish releases, or edit release notes.

## Deployment contract

- Resolve releases from `iglo-tech/iglo.monitor` (https://github.com/iglo-tech/iglo.monitor/releases); use `--repo iglo-tech/iglo.monitor` for repository-scoped `gh` commands.
- Resolve the exact release tag before changing the host. Never silently switch between stable and prerelease channels.
- Use the release artifact and `checksums-sha256.txt` from GitHub, not a local build.
- Preserve the existing data directory and service arguments.
- Keep a temporary copy of the installed binary only for immediate automatic rollback. Never retain a permanent binary backup. Deployment does not require locating or downloading the previous release.
- For a later rollback, deploy the requested older published release through this same procedure. Verify its download against its own checksum manifest.

For the known local instance, start with these discovered defaults but verify them read-only each time:

- SSH: `root@192.168.1.153`
- service: `iglo-monitor.service`
- binary: `/opt/iglo-monitor/iglo.monitor`
- data: `/opt/iglo-monitor/data`
- port: `3001`

## 1. Resolve and inspect

1. Resolve the requested tag and confirm its GitHub Release workflow succeeded.
2. Confirm the release contains `checksums-sha256.txt` and the expected platform artifacts.
3. Inspect the target OS, architecture, libc, service definition, current process, disk space, binary checksum, and HTTP status.
4. Re-read the actual systemd unit to obtain the binary path, data directory, host, and port. Treat the defaults above only as starting values.
5. Stop if the service is already unhealthy, the target is ambiguous, disk space cannot accommodate staging, the temporary copy and rollback staging, or the requested release is incomplete.

## 2. Select and verify the artifact

Select the Linux binary matching the host architecture and libc. Stop if none matches.

- `iglo.monitor-linux-x64` for `x86_64` with glibc.
- `iglo.monitor-linux-arm64` for `aarch64` with glibc.
- `iglo.monitor-linux-x64-musl` only for x64 musl systems.

For older releases, inspect the actual asset list. The prefix may be `pocketkuma` or `uptime-maku` instead of `iglo.monitor`. Match the same Linux architecture and libc suffix and require a unique checksum entry for the exact published filename.

Use unique staging paths for this deployment. Download the artifact and checksum file from the exact release. Verify SHA-256 locally, upload the artifact to a staging path on the installation filesystem, and verify SHA-256 again on the host.

Do not proceed if either checksum differs.

## 3. Smoke-test the staged binary

1. Make the staged binary executable.
2. Start it on an unused loopback port with a new temporary data directory.
3. Require the requested version in logs and a successful HTTP response.
4. Stop the temporary process gracefully.
5. Do not point the smoke test at production data.

## 4. Replace and verify

1. Record the running version, installed SHA-256, ownership and permissions. Copy the installed binary with its metadata into a fresh private temporary directory. Verify the copy against the recorded SHA-256 before replacement. Stop if the copy fails verification.
2. Set the staged binary's ownership and permissions to match the installation. Atomically replace the binary at its existing path and restart the existing systemd service.
3. Allow up to 30 seconds for all of these checks to pass:
    - systemd reports `active/running`;
    - HTTP responds successfully on the configured port;
    - logs from this start report the requested version;
    - the installed binary matches the published SHA-256.
4. On restart failure, failed verification or interruption after replacement, immediately follow step 5. On verified success, skip to step 6.

## 5. Roll back automatically

1. Capture the relevant journal and verify the temporary copy again against the original SHA-256.
2. Restore from the verified copy via a fresh staging file on the installation filesystem. Preserve the original ownership and permissions, verify the staged checksum and atomically replace the binary. Keep the recovery copy intact throughout verification.
3. Restart the service and repeat all four checks in step 4 against the original version and recorded SHA-256.
4. If recovery cannot be verified, stop further replacements. Preserve the recovery copy until resolved and report its path, checksum, failure details and current service state immediately. Never install an unverified copy. Continue to step 6 for safe cleanup.

## 6. Clean up and report

On every exit, stop any remaining smoke-test process before cleanup. Remove only this run's local and remote staging files, downloads and temporary smoke-test data. Remove the temporary binary copy and its directory after verified deployment or verified rollback, or on an abort before replacement when the original installation is confirmed intact. If the installation state is uncertain, preserve the recovery copy as in step 5. Confirm cleanup and report any leftovers.

Never delete production data, data backups, pre-existing backups or unrelated files. Leave the systemd unit and service arguments unchanged.

Report the requested release tag and URL, target host, selected artifact, expected and installed checksums, running version, systemd and HTTP state, rollback outcome and cleanup status.
