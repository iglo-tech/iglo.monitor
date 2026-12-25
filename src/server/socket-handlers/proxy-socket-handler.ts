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

interface LoadedMonitors {
    loaded(): Promise<ReadonlyArray<{ id: number; model: { proxy_id?: unknown } }>>;
}

/** Gives the running monitors the proxies that are stored for them. */
async function reloadProxies(runtime: RepositoryRuntime, monitors: LoadedMonitors) {
    // Before the proxies are read, because a monitor that is loaded later has the stored one.
    const loaded = await monitors.loaded();
    const stored = await runtime.runPromise(ProxyRepository.use(({ ofMonitors }) => ofMonitors));
    const proxyIDs = new Map(stored.map(({ id, proxy_id }) => [id, proxy_id]));
    for (const monitor of loaded) {
        if (proxyIDs.has(monitor.id)) {
            monitor.model.proxy_id = proxyIDs.get(monitor.id);
        }
    }
}

export const proxySocketHandler = (
    socket: ProxySocket,
    runtime: RepositoryRuntime,
    io: Pick<BunRealtimeAdapter, "to">,
    server: Pick<IgloMonitorServer, "sendMonitorList">,
    monitors: LoadedMonitors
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
                    await reloadProxies(runtime, monitors);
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
            await reloadProxies(runtime, monitors);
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
