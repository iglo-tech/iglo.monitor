import { checkForm } from "@/server/client-form";
import { sendDockerHostList } from "@/server/client";
import { checkLogin } from "@/server/socket-auth";
import { DockerHost } from "@/server/docker";
import { DockerHostRepository } from "@/server/repositories/docker-hosts";
import { errorMessage } from "@/server/services/error-message";
import type { DockerHostInput } from "@/server/repositories/docker-hosts";
import type { RepositoryRuntime } from "@/server/app-runtime";
import type { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import { log } from "@/server/logger";

type DockerSocket = {
    userID: number | null;
    on(event: string, listener: (...args: Array<never>) => Promise<void>): void;
};

type Ack = (reply: { ok: boolean; msg?: string; msgi18n?: boolean; id?: number }) => void;

export const dockerSocketHandler = (
    socket: DockerSocket,
    runtime: RepositoryRuntime,
    io: Pick<BunRealtimeAdapter, "to">,
    dockerTlsDir: string
) => {
    socket.on("addDockerHost", async (dockerHost: DockerHostInput, dockerHostID: number | null, callback: Ack) => {
        try {
            checkLogin(socket);
            const { userID } = socket;

            checkForm(dockerHost);
            const id = await runtime.runPromise(
                DockerHostRepository.use((hosts) =>
                    dockerHostID ? hosts.change(dockerHostID, dockerHost, userID) : hosts.add(dockerHost, userID)
                )
            );
            await sendDockerHostList(runtime, io, { userID });

            callback({
                ok: true,
                msg: "Saved.",
                msgi18n: true,
                id,
            });
        } catch (e) {
            callback({
                ok: false,
                msg: errorMessage(e),
            });
        }
    });

    socket.on("deleteDockerHost", async (dockerHostID: number, callback: Ack) => {
        try {
            checkLogin(socket);
            const { userID } = socket;

            await runtime.runPromise(DockerHostRepository.use((hosts) => hosts.delete(dockerHostID, userID)));
            await sendDockerHostList(runtime, io, { userID });

            callback({
                ok: true,
                msg: "successDeleted",
                msgi18n: true,
            });
        } catch (e) {
            callback({
                ok: false,
                msg: errorMessage(e),
            });
        }
    });

    socket.on("testDockerHost", async (dockerHost: DockerHostInput, callback: Ack) => {
        try {
            checkLogin(socket);

            let amount = await DockerHost.testDockerHost(dockerHost, dockerTlsDir);
            let msg;

            if (amount >= 1) {
                msg = "Connected Successfully. Amount of containers: " + amount;
            } else {
                msg = "Connected Successfully, but there are no containers?";
            }

            callback({
                ok: true,
                msg,
            });
        } catch (e) {
            log.error("docker", e);

            callback({
                ok: false,
                msg: errorMessage(e),
            });
        }
    });
};
