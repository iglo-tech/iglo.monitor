import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { Realtime } from "@/server/realtime";
import { errorMessage } from "@/server/services/error-message";
import { logModule } from "@/server/services/logging";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";

export class StatsNotRead extends Schema.TaggedError<StatsNotRead>()("StatsNotRead", {
    message: Schema.String,
    cause: Schema.Defect(),
}) {}

const CertificateRow = Schema.Struct({ info: Schema.Unknown });
/** An imported database can hold anything in these fields. */
const TargetRow = Schema.Struct({
    type: Schema.Unknown,
    url: Schema.Unknown,
    hostname: Schema.Unknown,
    grpcUrl: Schema.Unknown,
});

interface Period {
    readonly uptime: number;
    readonly avgPing: number | null;
}

interface Domain {
    readonly daysRemaining: number;
    readonly expiry: Date;
}

/** The parts that code which is not rewritten yet provides. */
export interface LegacyStats {
    /** Until `Heartbeats` has them (#115). */
    stats(monitorID: number): Promise<Record<"day" | "month" | "year", Period>>;
    /** Fails if the domain of this target is not supported. */
    domainExpiry(target: typeof TargetRow.Type): Promise<Domain | null>;
}

/** Null if the domain is not supported, or not known: the page then shows no date. */
const domainExpiry = (legacy: LegacyStats, target: typeof TargetRow.Type) =>
    Effect.tryPromise(() => legacy.domainExpiry(target)).pipe(
        Effect.catchTag("UnknownError", () => Effect.succeed<Domain | null>(null))
    );

/** Tells the pages of an account how a monitor does: its uptime, ping, certificate and domain. */
export class MonitorStats extends Context.Service<
    MonitorStats,
    {
        /** Does nothing while the account has no page open. The events carry the ID as it is given here. */
        publish(userID: number, monitorID: number | string): Effect.Effect<void, StatsNotRead | SqliteError>;
    }
>()("iglo.monitor/services/MonitorStats") {
    static readonly layerFromLegacy = (legacy: LegacyStats) =>
        Layer.effect(
            MonitorStats,
            Effect.gen(function* () {
                const { adapter } = yield* Realtime;
                const sqlite = yield* Sqlite;

                return MonitorStats.of({
                    publish: Effect.fn("MonitorStats.publish")(
                        function* (userID: number, monitorID: number | string) {
                            if (!adapter.rooms.has(userID)) {
                                yield* Effect.logDebug("No clients in the room, no need to send stats");
                                return;
                            }
                            const pages = adapter.to(userID);
                            const { day, month, year } = yield* Effect.tryPromise({
                                try: () => legacy.stats(Number(monitorID)),
                                catch: (cause) => new StatsNotRead({ message: errorMessage(cause), cause }),
                            });
                            const ping = day.avgPing === null ? null : Number(day.avgPing.toFixed(2));
                            pages.emit("avgPing", monitorID, ping);
                            pages.emit("uptime", monitorID, 24, day.uptime);
                            pages.emit("uptime", monitorID, 720, month.uptime);
                            pages.emit("uptime", monitorID, "1y", year.uptime);

                            const [certificate] = yield* sqlite.getAll(
                                CertificateRow,
                                "SELECT info_json AS info FROM monitor_tls_info WHERE monitor_id = ? LIMIT 1",
                                [monitorID]
                            );
                            if (certificate) {
                                pages.emit("certInfo", monitorID, certificate.info);
                            }

                            const [target] = yield* sqlite.getAll(
                                TargetRow,
                                "SELECT type, url, hostname, grpc_url AS grpcUrl FROM monitor WHERE id = ?",
                                [monitorID]
                            );
                            const domain = target ? yield* domainExpiry(legacy, target) : null;
                            if (domain) {
                                pages.emit("domainInfo", monitorID, domain.daysRemaining, domain.expiry);
                            }
                        },
                        Effect.annotateLogs(logModule("monitor"))
                    ),
                });
            })
        );
}
