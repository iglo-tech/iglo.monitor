import { checkForm } from "@/server/client-form";
import { sendRemoteBrowserList } from "@/server/client";
import { checkLogin } from "@/server/socket-auth";
import { RemoteBrowserRepository } from "@/server/repositories/remote-browsers";
import { errorMessage } from "@/server/services/error-message";
import type { RemoteBrowserInput } from "@/server/repositories/remote-browsers";
import type { RepositoryRuntime } from "@/server/app-runtime";
import type { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import type { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { log } from "@/server/logger";

type RemoteBrowserSocket = {
    userID: number | null;
    on(event: string, listener: (...args: Array<never>) => Promise<void>): void;
};

type Ack = (reply: { ok: boolean; msg?: string; msgi18n?: boolean; id?: number }) => void;

export const remoteBrowserSocketHandler = (
    socket: RemoteBrowserSocket,
    runtime: RepositoryRuntime,
    io: Pick<BunRealtimeAdapter, "to">,
    server: Pick<IgloMonitorServer, "getLoadedMonitorType" | "getMonitorType">
) => {
    socket.on(
        "addRemoteBrowser",
        async (remoteBrowser: RemoteBrowserInput, remoteBrowserID: number | null, callback: Ack) => {
            try {
                checkLogin(socket);

                const { userID } = socket;
                checkForm(remoteBrowser);
                const id = await runtime.runPromise(
                    RemoteBrowserRepository.use((browsers) =>
                        remoteBrowserID
                            ? browsers.change(remoteBrowserID, remoteBrowser, userID)
                            : browsers.add(remoteBrowser, userID)
                    )
                );
                if (remoteBrowserID) {
                    await server.getLoadedMonitorType("real-browser")?.resetRemoteBrowser(remoteBrowserID, userID);
                }
                await sendRemoteBrowserList(runtime, io, { userID });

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
        }
    );

    socket.on("deleteRemoteBrowser", async (remoteBrowserID: number, callback: Ack) => {
        try {
            checkLogin(socket);

            const { userID } = socket;
            await runtime.runPromise(
                RemoteBrowserRepository.use((browsers) => browsers.delete(remoteBrowserID, userID))
            );
            await server.getLoadedMonitorType("real-browser")?.resetRemoteBrowser(remoteBrowserID, userID);
            await sendRemoteBrowserList(runtime, io, { userID });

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

    socket.on("testRemoteBrowser", async (remoteBrowser: { url: string }, callback: Ack) => {
        try {
            checkLogin(socket);

            const monitorType = await server.getMonitorType("real-browser");
            let check = await monitorType.testRemoteBrowser(remoteBrowser.url);
            log.info("remoteBrowser", "Tested remote browser: " + check);
            let msg;

            if (check) {
                msg = "Connected Successfully.";
            }

            callback({
                ok: true,
                msg,
            });
        } catch (e) {
            log.error("remoteBrowser", e);

            callback({
                ok: false,
                msg: errorMessage(e),
            });
        }
    });
};
