# Operating iglo.monitor

The canonical repository is [iglo-tech/iglo.monitor](https://github.com/iglo-tech/iglo.monitor). Download binaries from its [Releases](https://github.com/iglo-tech/iglo.monitor/releases). See the [README](../README.md) for installation and the supported Uptime Kuma SQLite migration path.

## Reverse proxy

iglo.monitor listens on port `3001` by default. Forward requests to the configured host and port, and enable WebSocket forwarding so the dashboard can receive live updates.

When running a proxy on the same host, bind iglo.monitor to loopback:

```bash
./iglo.monitor --host=127.0.0.1 --port=3001 --data-dir=/path/to/data
```

Configure HTTPS at the proxy. In **Settings → Reverse Proxy**, enable **Trust Proxy** when your trusted proxy supplies `X-Forwarded-*` headers. Restrict direct access to the backend port when trusting those headers. Without **Trust Proxy**, everyone behind a reverse proxy shares one address, and so its limit of login attempts: 20 at once, and one more each second. The number of open connections before a login is limited in the same way: 128 for each address, 256 in total. So is the number of messages before a login: 100 at once for each address, and ten more each second. IPv6 addresses count by their /64 network. With **Trust Proxy**, the proxy must set `X-Forwarded-For` itself instead of adding to a value that the client sent, because the first address counts. While very many networks try to log in at the same time, a login can be told that the server is busy and may need several tries. Clients that are logged in keep their connection.

## HTTPS without a proxy

The server can serve HTTPS itself. Pass a PEM key and a PEM certificate, with the intermediate certificates after your own in the same file:

```bash
./iglo.monitor --ssl-key=/path/to/key.pem --ssl-cert=/path/to/cert.pem --data-dir=/path/to/data
```

The port then serves HTTPS and WSS only. Plain HTTP no longer works on it, so point proxies, tunnels, health checks and push URLs to `https://`.

Each option also has two variables. The argument wins over the first variable, and the first over the second:

| Argument               | Variable                          | Generic variable     |
| ---------------------- | --------------------------------- | -------------------- |
| `--ssl-key`            | `IGLO_MONITOR_SSL_KEY`            | `SSL_KEY`            |
| `--ssl-cert`           | `IGLO_MONITOR_SSL_CERT`           | `SSL_CERT`           |
| `--ssl-key-passphrase` | `IGLO_MONITOR_SSL_KEY_PASSPHRASE` | `SSL_KEY_PASSPHRASE` |

Set the passphrase of an encrypted key in a variable, because arguments are visible in the process list.

The server does not start when only one of key and certificate is set, when a file or the passphrase cannot be used, or when one of these arguments is empty, as in `--ssl-key=`. An empty variable counts as not set.

The files are read only at startup, so restart the server after you renew the certificate.

## Cloudflare Tunnel

Install `cloudflared` on the host running iglo.monitor. Configure a tunnel that forwards to the application's local HTTP address, for example `http://127.0.0.1:3001`.

**Settings → Reverse Proxy** shows whether `cloudflared` is available and lets you start or stop a tunnel using its token. Preserve the token as a credential. Enable **Trust Proxy** if the tunnel supplies the forwarded headers needed by your deployment.

## Outbound HTTP redirects

HTTP, keyword, and JSON-query monitors require an HTTP or HTTPS URL. The shared HTTP client accepts only these schemes for both initial requests and redirects. These monitors follow redirects up to their configured limit, including redirects to internal HTTP or HTTPS addresses. An origin change drops configured credentials even when the destination is internal. Same-origin redirects use the usual request headers and method rules. A change of scheme, hostname, or port crosses origins.

To send the HTTP requests of notifications through a proxy, set `notification_proxy` (or `NOTIFICATION_PROXY`) to its address, for example `http://proxy.example:3128`. It applies to every provider that uses HTTP except Apprise and Nostr. SMTP connects directly. An address that `NO_PROXY` lists bypasses this proxy too, except for Web push. Without `notification_proxy`, most providers use `HTTPS_PROXY` and `HTTP_PROXY`, but Web push connects directly.

Encode special characters in the login of the proxy, such as `%40` for `@`. An error text leaves out the answer of a service if it contains the user name or the password of the proxy, so a common word as the login hides more answers. The status is always shown.

On a cross-origin redirect, monitor and notification requests drop configured headers, including authentication and cookies. Outbound requests also drop TLS client credentials. Later redirects never restore those credentials or configured headers, even if they return to the original origin. Proxy authentication stays scoped to the configured proxy. A request fails if following a cross-origin redirect would resend its body, such as a POST redirected with HTTP 307 or 308. Configure the final URL directly if that endpoint requires the original credentials or body.

### Notification requests

The following applies to all notification providers that send over HTTP, not only webhooks, unless stated otherwise:

- A notification fails if a redirect turns its POST or PUT into a GET, because the follow-up request would omit the payload. This is the usual result of HTTP 301, 302, or 303, for example when a server redirects `http://` to `https://`. Enter the final URL in the notification settings. A same-origin 307 or 308 can still deliver the payload.
- Google Apps Script is the exception. It processes the POST and then redirects from `https://script.google.com` to its result on `https://script.googleusercontent.com`. Google Sheets notifications and webhooks that point to Apps Script follow that redirect, without configured headers or the payload, and fail if the result is an error or another redirect. A redirect to a Google sign-in page means that access to the web app is not set to **Anyone**.
- A server address in the form `name:port`, such as `localhost:8088/push`, is treated as `http://`. This includes `name:443`, so the request is sent unencrypted; enter `https://` for an encrypted connection. Any other address needs `http://` or `https://`.
- An HTTP monitor with a `name:port` URL is also checked over `http://`, even if the port is 443. Such a monitor can be edited and moved without a scheme, except in the browser form, which asks for `http://` or `https://`.

### Error messages

Errors from HTTP requests omit credentials, query strings, and fragments from URLs. Notification errors also omit the path, because it often contains a token. Monitor errors keep the path. Messages stored by earlier versions are not changed.

## Proxies of monitors

`NO_PROXY` in the environment of the server also applies to a proxy that is set on a monitor: the HTTP requests of the monitor to a host that is listed there go directly. The connection that reads the certificate still goes through the proxy. Leave the host out of `NO_PROXY` to send everything through the proxy of the monitor.

## Push URLs

A push monitor waits for requests to `/api/push/<token>`. The token in the path is the only login, so treat the URL like a password. These values can be added to the URL:

| Value    | Without it | Meaning                                                                                          |
| -------- | ---------- | ------------------------------------------------------------------------------------------------ |
| `status` | `up`       | Only `up` in lower case means up. Every other text means down, also `UP` and `1`.                |
| `msg`    | `OK`       | The message of the heartbeat.                                                                    |
| `ping`   | none       | Milliseconds from 0 to 100000000000. The number at the start of the text counts, so `5abc` is 5. |

- With **Upside Down Mode**, up counts as down and down as up. During a maintenance, the heartbeat gets the status of the maintenance and the message `Monitor under maintenance` instead.
- An empty value counts as missing. If a value is there twice, the first one counts.
- Every usual method counts as a push, also `HEAD` and `OPTIONS`. A link preview or a check that opens the URL therefore counts as `up`, unless the URL has another `status`.
- The body of the request is ignored. Send the values in the URL. A body that is too large gets status 413, and the push does not count.
- The answer is `{"ok":true}` with status 200, and for `HEAD` only the status. An unknown token, a paused monitor, an invalid ping and an error of the server get status 404 and `{"ok":false,"msg":"..."}` with the reason. For an error of the server, the server log says more.

## Server timezone

The server uses one timezone for its background jobs, the times in notifications, and the maintenance windows that are set to **Same as Server Timezone**. It takes the first valid one of these:

1. the environment variable `TZ`, for example `TZ=Europe/Warsaw`;
2. **Settings → General → Server Timezone**. The first login stores the timezone of the browser there;
3. the timezone of the host, or else UTC.

While `TZ` sets the timezone, the settings page shows it, and the field cannot be changed or saved. An invalid `TZ` is ignored with a warning in the log.

An offset such as `+05:30` works too, and maintenance windows use it exactly. Only the daily cleanup of old data needs a named timezone: it converts offsets of whole hours, and with any other offset it runs in UTC, and the settings page shows a warning.

## Maintenance

Open **Maintenance** from the profile menu to create a maintenance window. Choose the affected monitors, schedule, duration, and timezone. Maintenance windows can be paused, edited, or deleted from the same screen.

A monitor under maintenance reports maintenance status instead of its usual up/down status.

## MySQL logins

A MySQL account that uses `caching_sha2_password` (the default since MySQL 8.0) or `sha256_password` sends its password only over TLS, or encrypted with the public key of the server. This query, run by an administrator, shows what each account uses:

```sql
SELECT user, host, plugin FROM mysql.user;
```

With `caching_sha2_password`, the server remembers a successful login until it restarts or someone runs `FLUSH PRIVILEGES`. Until then, a monitor without TLS can work, and go down afterwards. Accounts with `mysql_native_password` are not affected.

Add one of these options to the connection string of the monitor. If the string already has a `?`, add the option with `&` instead of a second `?`.

**TLS with a verified certificate** is the safe way. If a public authority signed the certificate:

```text
mysql://user@db.example.com:3306/app?ssl={"verifyIdentity":true}
```

`verifyIdentity` checks that the certificate belongs to the host in the connection string. Without it, any certificate of a trusted authority is accepted.

For any other authority, add its certificate. Do this also if the authority is installed on the monitor host, because it depends on the system whether iglo.monitor finds it there:

```text
mysql://user@db.example.com:3306/app?ssl={"verifyIdentity":true,"ca":"-----BEGIN CERTIFICATE-----\nMIID...\n-----END CERTIFICATE-----\n"}
```

It must be on one line, with `\n` for each line break and `%2B` for each `+`. This command prints it that way, and removes the null byte at the end of the files that MySQL creates:

```bash
tr -d '\000' < ca.pem | awk '{printf "%s\\n", $0}' | sed 's/+/%2B/g'
```

**The certificate that MySQL creates for itself** does not contain the host name, so `verifyIdentity` refuses it. Use `ssl={"ca":"..."}` without `verifyIdentity`, with the `ca.pem` from the data directory of that server. This is safe only if the authority belongs to that server alone. The server creates it on its first start, so servers that were cloned later share it.

**Without TLS, with the key of the server:** use `public_key.pem` from the data directory of the server and the same command. The quotes are required:

```text
mysql://user@db.example.com:3306/app?serverPublicKey="-----BEGIN PUBLIC KEY-----\nMIIB...\n-----END PUBLIC KEY-----\n"
```

This protects the password, but not the queries and their results.

**Without TLS, with any key:** `allowPublicKeyRetrieval=true` accepts the key that the server sends without verifying it. Someone who can intercept the connection can send their own key and learn the password. Use it only on a network that you trust.

## API keys

Create and manage keys in **Settings → API Keys**. Copy it when created and store it securely; the full value is not shown again. Keys can be disabled or deleted, and can have an expiry date. They currently authenticate no requests. Scoped agent authentication is tracked in [#83](https://github.com/iglo-tech/iglo.monitor/issues/83).

## Password recovery

If you can sign in, change your password in **Settings → Security**.

If you are locked out, use the recovery script from an iglo.monitor source checkout with Bun and its locked dependencies installed. These administrative scripts run from source; they are separate from the compiled server executable.

1. Stop the running instance and back up its data directory.
2. From the source checkout, run the interactive reset against that instance's data directory:

    ```bash
    bun run reset-password --data-dir=/path/to/data
    ```

3. Restart iglo.monitor and sign in with the new password. Resetting the password also resets the session signing secret.

If two-factor authentication is preventing access, the separate recovery command is:

```bash
bun run remove-2fa --data-dir=/path/to/data
```

The SQLite filename remains `kuma.db` to preserve the tested database upgrade path.
