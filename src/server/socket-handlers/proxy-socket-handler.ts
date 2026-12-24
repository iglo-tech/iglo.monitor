import { sendProxyList } from "@/server/client";
import { validateProxyDefinition } from "@/server/proxy-validation";
import { ProxyRepository } from "@/server/repositories/proxies";
import { errorMessage } from "@/server/services/error-message";
import { checkLogin } from "@/server/socket-auth";
import type { RepositoryRuntime } from "@/server/app-runtime";
import type { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import type { IgloMonitorServer } from "@/server/iglo-monitor-server";
import type { ProxyInput } from "@/server/proxy-validation";

type ProxySocket = {
    userID: number | null;
    on(event: string, listener: (...args: Array<never>) => Promise<void>): void;
};

type Ack = (reply: { ok: boolean; msg?: string; msgi18n?: boolean; id?: number }) => void;

type ProxyServer = Pick<IgloMonitorServer, "sendMonitorList"> & {
    monitorList: Record<number, { proxy_id: unknown } | undefined>;
};

/** Gives the running monitors the proxies that are stored for them. */
async function reloadProxies(runtime: RepositoryRuntime, { monitorList }: ProxyServer) {
    for (const { id, proxy_id } of await runtime.runPromise(ProxyRepository.use(({ ofMonitors }) => ofMonitors))) {
        const monitor = monitorList[id];
        if (monitor) {
            monitor.proxy_id = proxy_id;
        }
    }
}

export const proxySocketHandler = (
    socket: ProxySocket,
    runtime: RepositoryRuntime,
    io: Pick<BunRealtimeAdapter, "to">,
    server: ProxyServer
) => {
    socket.on(
        "addProxy",
        async (input: ProxyInput & { applyExisting?: unknown }, proxyID: number | null, callback: Ack) => {
            try {
                checkLogin(socket);
                const { userID } = socket;

                const proxy = validateProxyDefinition(input);
                const applyExisting = Boolean(input.applyExisting);
                const id = await runtime.runPromise(
                    ProxyRepository.use((proxies) =>
                        proxyID
                            ? proxies.change(proxyID, proxy, applyExisting, userID)
                            : proxies.add(proxy, applyExisting, userID)
                    )
                );
                // First, so that no monitor goes on without the stored proxy if a list cannot be sent.
                if (applyExisting) {
                    await reloadProxies(runtime, server);
                }
                await sendProxyList(runtime, io, { userID });
                if (applyExisting) {
                    await server.sendMonitorList({ userID });
                }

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

    socket.on("deleteProxy", async (proxyID: number, callback: Ack) => {
        try {
            checkLogin(socket);
            const { userID } = socket;

            await runtime.runPromise(ProxyRepository.use((proxies) => proxies.delete(proxyID, userID)));
            await reloadProxies(runtime, server);
            await sendProxyList(runtime, io, { userID });
            await server.sendMonitorList({ userID });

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
};
