import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { PENDING, UP } from "@/constants";
import { otherOwnerSql } from "@/server/account-ownership";
import { CheckError, checkError } from "@/server/connection-error";
import { DockerHost } from "@/server/docker";
import httpClient from "@/server/http-client";
import type { HttpClientOptions } from "@/server/http-client";
import { checkFailed } from "@/server/monitor-types/check";
import type { MonitorCheck } from "@/server/monitor-types/check";
import { attempt } from "@/server/monitor-types/connection";
import { logModule } from "@/server/services/logging";
import { Sqlite } from "@/server/services/sqlite";
import { dockerURL } from "@/util/docker-url";

/** Any value, because an imported database can hold anything. */
const DockerSettings = Schema.Struct({
    name: Schema.Unknown,
    user_id: Schema.Unknown,
    docker_host: Schema.Unknown,
    docker_container: Schema.Unknown,
    timeout: Schema.Number,
    ignore_tls: Schema.Unknown,
});
type DockerSettings = typeof DockerSettings.Type;

const Found = Schema.Struct({ found: Schema.Number });
const HostRow = Schema.Struct({ docker_type: Schema.Unknown, docker_daemon: Schema.Unknown });
type HostRow = typeof HostRow.Type;

interface ContainerState {
    readonly Running?: unknown;
    readonly Paused?: unknown;
    readonly Restarting?: unknown;
    readonly Status?: unknown;
    readonly Health?: { readonly Status: string } | null;
}

const hasState = (data: unknown): data is { State: ContainerState } =>
    typeof data === "object" && data !== null && "State" in data && Boolean(data.State);

const down = (error: CheckError) => Effect.fail(checkFailed(error));

/** What the daemon says about the container, as the state of the monitor. */
const judge = (data: unknown) => {
    if (!hasState(data)) {
        return down(new CheckError("Container state is not available"));
    }
    const { State: state } = data;
    if (!state.Running) {
        return down(checkError`Container State is ${state.Status}`);
    }
    if (state.Paused) {
        return down(new CheckError("Container is in a paused state"));
    }
    if (state.Restarting) {
        return Effect.succeed({ status: PENDING, msg: "Container is reporting it is currently restarting" });
    }
    // Without a health check, Health may not be there.
    if (!state.Health || state.Health.Status === "none") {
        return Effect.succeed({
            status: UP,
            msg: `Container has not reported health and is currently ${String(state.Status)}. As it is running, it is considered UP. Consider adding a health check for better service visibility`,
        });
    }
    if (state.Health.Status === "unhealthy") {
        return down(new CheckError("Container State is unhealthy according to its healthcheck"));
    }
    return Effect.succeed(
        state.Health.Status === "healthy"
            ? { status: UP, msg: "healthy" }
            : { status: PENDING, msg: state.Health.Status }
    );
};

/** How to reach the daemon of a host. */
const requestTo = Effect.fnUntraced(function* (
    host: HostRow,
    path: string,
    settings: DockerSettings,
    dockerTlsDir: string
) {
    const options: HttpClientOptions = {
        url: path,
        timeout: settings.timeout * 1000,
        headers: { Accept: "*/*" },
    };
    if (host.docker_type === "socket") {
        return { ...options, socketPath: String(host.docker_daemon), url: `http://localhost${path}` };
    }
    if (host.docker_type !== "tcp") {
        return options;
    }
    const baseURL = dockerURL(String(host.docker_daemon));
    const tls = yield* attempt(() => DockerHost.getHttpsAgentOptions("tcp", baseURL, dockerTlsDir));
    yield* Effect.logDebug(
        `[${String(settings.name)}] Docker-over-TCP uses Bun fetch TLS; legacy TLS renegotiation is not supported`
    ).pipe(Effect.annotateLogs(logModule("monitor")));
    return { ...options, baseURL, tls: { ...tls, rejectUnauthorized: !settings.ignore_tls } };
});

/** Asks a Docker daemon for the state of a container. */
export const makeDockerCheck = (dockerTlsDir: string) =>
    Effect.gen(function* () {
        const sqlite = yield* Sqlite;
        const check: MonitorCheck<DockerSettings> = {
            config: DockerSettings,
            check: Effect.fnUntraced(function* (settings) {
                // Docker reports container names with a leading slash.
                const container = String(settings.docker_container ?? "").replace(/^\//, "");
                if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/.test(container)) {
                    return yield* down(new CheckError("Invalid Docker container name or ID"));
                }
                const ofOthers = yield* sqlite
                    .getAll(Found, otherOwnerSql("docker_host"), [
                        settings.user_id ?? null,
                        settings.docker_host ?? null,
                    ])
                    .pipe(Effect.mapError((error) => checkFailed(error.cause)));
                const [host] =
                    ofOthers.length > 0
                        ? []
                        : yield* sqlite
                              .getAll(HostRow, "SELECT docker_type, docker_daemon FROM docker_host WHERE id = ?", [
                                  settings.docker_host,
                              ])
                              .pipe(Effect.mapError((error) => checkFailed(error.cause)));
                if (!host) {
                    return yield* down(new CheckError("Failed to load docker host config"));
                }
                const options = yield* requestTo(
                    host,
                    `/containers/${encodeURIComponent(container)}/json`,
                    settings,
                    dockerTlsDir
                );
                const { data } = yield* attempt((interruption) => httpClient.request({ ...options, interruption }));
                return yield* judge(data);
            }),
        };
        return check;
    });
