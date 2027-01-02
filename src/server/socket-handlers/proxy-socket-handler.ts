import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import { sendProxyList } from "@/server/client";
import { isForm } from "@/server/client-form";
import type { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { SentID } from "@/server/monitor-id";
import { validateProxyDefinition } from "@/server/proxy-validation";
import type { ProxyInput } from "@/server/proxy-validation";
import { ProxyRepository } from "@/server/repositories/proxies";
import { MonitorLifecycle } from "@/server/services/monitor-lifecycle";
import { legacyRequest, onRequest, RequestRefused } from "@/server/socket-session";
import type { SessionRuntime } from "@/server/socket-session";

/** The proxies of an account. */
export function proxySocketHandler(
    socket: Parameters<typeof onRequest>[1],
    runtime: SessionRuntime<MonitorLifecycle | ProxyRepository>,
    io: Pick<BunRealtimeAdapter, "to">,
    server: Pick<IgloMonitorServer, "sendMonitorList">
): void {
    const sendProxies = (userID: number) => sendProxyList(io, userID);
    const sendMonitors = (userID: number) => legacyRequest(() => server.sendMonitorList({ userID }));

    /** Gives the running monitors the proxies that are stored for them. */
    const reloadProxies = Effect.gen(function* () {
        // Before the proxies are read, because a monitor that is loaded later has the stored one.
        const loaded = yield* MonitorLifecycle.use(({ loaded }) => loaded);
        const stored = yield* ProxyRepository.use(({ ofMonitors }) => ofMonitors);
        const proxyIDs = new Map(stored.map(({ id, proxy_id }) => [id, proxy_id]));
        for (const monitor of loaded) {
            const proxyID = proxyIDs.get(monitor.id);
            if (proxyID !== undefined) {
                monitor.settings = { ...monitor.settings, proxy_id: proxyID };
            }
        }
    });

    onRequest(
        runtime,
        socket,
        { event: "addProxy", args: Schema.Tuple([Schema.Unknown, SentID]) },
        Effect.fnUntraced(function* (userID, [sent, proxyID]) {
            const input: ProxyInput & { readonly applyExisting?: unknown } = isForm(sent) ? sent : {};
            const proxy = yield* validateProxyDefinition(input).pipe(
                Effect.mapError(({ message, cause }) => new RequestRefused({ message, cause }))
            );
            const applyExisting = Boolean(input.applyExisting);
            const id = yield* ProxyRepository.use((proxies) =>
                proxyID
                    ? proxies.change(proxyID, proxy, applyExisting, userID)
                    : proxies.add(proxy, applyExisting, userID)
            );
            // First, so that no monitor goes on without the stored proxy if a list cannot be sent.
            if (applyExisting) {
                yield* reloadProxies;
            }
            yield* sendProxies(userID);
            if (applyExisting) {
                yield* sendMonitors(userID);
            }
            return { msg: "Saved.", msgi18n: true, id };
        })
    );

    onRequest(
        runtime,
        socket,
        { event: "deleteProxy", args: Schema.Tuple([SentID]) },
        Effect.fnUntraced(function* (userID, [proxyID]) {
            yield* ProxyRepository.use((proxies) => proxies.delete(proxyID, userID));
            yield* reloadProxies;
            yield* sendProxies(userID);
            yield* sendMonitors(userID);
            return { msg: "successDeleted", msgi18n: true };
        })
    );
}
