import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RepositoryRuntime } from "@/server/app-runtime";
import type { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import { sendDockerHostList } from "@/server/client";
import { readForm } from "@/server/client-form";
import { DockerHost } from "@/server/docker";
import { log } from "@/server/logger";
import { SentID } from "@/server/monitor-id";
import { DockerHostRepository } from "@/server/repositories/docker-hosts";
import { legacyRequest, onRequest } from "@/server/socket-session";

/** The Docker hosts of an account. */
export function dockerSocketHandler(
    socket: Parameters<typeof onRequest>[1],
    runtime: RepositoryRuntime,
    io: Pick<BunRealtimeAdapter, "to">,
    dockerTlsDir: string
): void {
    const sendHosts = (userID: number) => legacyRequest(() => sendDockerHostList(runtime, io, { userID }));

    onRequest(
        runtime,
        socket,
        { event: "addDockerHost", args: Schema.Tuple([Schema.Unknown, SentID]) },
        Effect.fnUntraced(function* (userID, [sent, hostID]) {
            const host = yield* readForm(sent);
            const id = yield* DockerHostRepository.use((hosts) =>
                hostID ? hosts.change(hostID, host, userID) : hosts.add(host, userID)
            );
            yield* sendHosts(userID);
            return { msg: "Saved.", msgi18n: true, id };
        })
    );

    onRequest(
        runtime,
        socket,
        { event: "deleteDockerHost", args: Schema.Tuple([SentID]) },
        Effect.fnUntraced(function* (userID, [hostID]) {
            yield* DockerHostRepository.use((hosts) => hosts.delete(hostID, userID));
            yield* sendHosts(userID);
            return { msg: "successDeleted", msgi18n: true };
        })
    );

    onRequest(
        runtime,
        socket,
        { event: "testDockerHost", args: Schema.Tuple([Schema.Unknown]) },
        Effect.fnUntraced(function* (_userID, [sent]) {
            const host = yield* readForm(sent);
            const amount = yield* legacyRequest(() => DockerHost.testDockerHost(host, dockerTlsDir)).pipe(
                Effect.tapError(({ cause }) => Effect.sync(() => log.error("docker", cause)))
            );
            return {
                msg:
                    amount >= 1
                        ? `Connected Successfully. Amount of containers: ${amount}`
                        : "Connected Successfully, but there are no containers?",
            };
        })
    );
}
