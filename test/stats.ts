import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import { Realtime } from "@/server/realtime";
import { DomainExpiry } from "@/server/services/domain-expiry";
import { Heartbeats } from "@/server/services/heartbeats";
import { layerLogging } from "@/server/services/logging";
import { MonitorStats } from "@/server/services/monitor-stats";
import { Sqlite } from "@/server/services/sqlite";
import type { UptimeStats } from "@/server/uptime";
import type { SQLiteStore } from "@/server/sqlite-store";
import { makeStatsPublisher } from "@/server/stats-publisher";

/** Records what the pages get. Only the given accounts have one open. */
class RecordingAdapter extends BunRealtimeAdapter {
    declare readonly rooms: BunRealtimeAdapter["rooms"];
    readonly events: Array<{ userID: unknown; event: ReadonlyArray<unknown> }> = [];

    constructor(accounts: ReadonlyArray<number>) {
        super();
        this.rooms = new Map(accounts.map((userID) => [userID, new Set()]));
    }

    override to(userID: number | string | null) {
        return {
            emit: (...event: ReadonlyArray<unknown>) => {
                this.events.push({ userID, event });
            },
        };
    }
}

interface Parts {
    findDomain?: DomainExpiry["Service"]["find"];
    stats: (monitorID: number) => Promise<UptimeStats>;
}

/** The statistics of a server without its connections and without the lookups of domains. */
export function makeStats(
    store: SQLiteStore,
    { stats, findDomain = () => Effect.succeed(null) }: Parts,
    accounts: ReadonlyArray<number> = [1]
) {
    const adapter = new RecordingAdapter(accounts);
    const runtime = ManagedRuntime.make(
        MonitorStats.layer.pipe(
            Layer.provide(Layer.mock(DomainExpiry, { find: findDomain })),
            Layer.provide(Layer.mock(Heartbeats, { stats: (monitorID) => Effect.promise(() => stats(monitorID)) })),
            Layer.provide(
                Layer.succeed(Realtime, {
                    adapter,
                    accept: () => Effect.die("No connections here"),
                    open: () => Effect.void,
                    receive: () => Effect.void,
                })
            ),
            Layer.provide(Sqlite.layerFromStore(store)),
            Layer.provideMerge(layerLogging)
        )
    );
    return { ...makeStatsPublisher(runtime), events: adapter.events };
}

/** For a test that does not look at the statistics. */
export const noStats = { publish: async () => {} };
