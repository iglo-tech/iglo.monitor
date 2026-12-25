import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import type { SentID } from "@/server/monitor-id";
import type { ProxyDefinition } from "@/server/proxy-validation";
import { findsRow, IdRow, storedTable } from "@/server/repositories/stored-table";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";

export class ProxyNotFound extends Schema.TaggedError<ProxyNotFound>()("ProxyNotFound", {
    message: Schema.String,
}) {}

/** The stored row. A client gets these names. */
export interface ProxyEntry {
    readonly id: number;
    readonly user_id: unknown;
    readonly protocol: unknown;
    readonly host: unknown;
    readonly port: unknown;
    readonly auth: unknown;
    readonly username: unknown;
    readonly password: unknown;
    readonly active: unknown;
    readonly default: unknown;
    readonly created_date: unknown;
}

interface MonitorProxy {
    readonly id: number;
    readonly proxy_id: unknown;
}

const proxies = storedTable("proxy", [
    "user_id",
    "protocol",
    "host",
    "port",
    "auth",
    "username",
    "password",
    "active",
    "default",
    "created_date",
]);
const monitors = storedTable("monitor", ["proxy_id"]);

const valuesOf = (proxy: ProxyDefinition) => [
    proxy.protocol,
    proxy.host,
    proxy.port,
    proxy.auth,
    proxy.username,
    proxy.password,
    proxy.active,
    proxy.default,
];

/** The proxies of each account. An account has at most one default, so a new default replaces the old one. */
export class ProxyRepository extends Context.Service<
    ProxyRepository,
    {
        list(userID: number | null): Effect.Effect<ReadonlyArray<ProxyEntry>, SqliteError>;
        /** With `applyExisting`, all monitors of the account use the proxy afterwards. */
        add(
            proxy: ProxyDefinition,
            applyExisting: boolean,
            userID: number | null
        ): Effect.Effect<number, ProxyNotFound | SqliteError>;
        change(
            id: typeof SentID.Type,
            proxy: ProxyDefinition,
            applyExisting: boolean,
            userID: number | null
        ): Effect.Effect<number, ProxyNotFound | SqliteError>;
        /** Its monitors run without a proxy afterwards. */
        delete(id: typeof SentID.Type, userID: number | null): Effect.Effect<void, ProxyNotFound | SqliteError>;
        /** The proxy that each monitor of every account uses. */
        readonly ofMonitors: Effect.Effect<ReadonlyArray<MonitorProxy>, SqliteError>;
    }
>()("iglo.monitor/repositories/ProxyRepository") {
    static readonly layer = Layer.effect(
        ProxyRepository,
        Effect.gen(function* () {
            const sqlite = yield* Sqlite;
            const notFound = new ProxyNotFound({ message: "proxy not found" });

            /** Stores the proxy with a statement that returns its ID, and what it changes for the others. */
            const save = (
                sql: string,
                params: Array<unknown>,
                proxy: ProxyDefinition,
                applyExisting: boolean,
                userID: number | null
            ) =>
                sqlite.transaction(
                    Effect.gen(function* () {
                        if (proxy.default) {
                            yield* sqlite.exec('UPDATE proxy SET "default" = 0 WHERE "default" = 1 AND user_id = ?', [
                                userID,
                            ]);
                        }
                        const [saved] = yield* sqlite.query(IdRow, sql, params);
                        if (saved === undefined) {
                            return yield* notFound;
                        }
                        if (applyExisting) {
                            yield* sqlite.exec("UPDATE monitor SET proxy_id = ? WHERE user_id = ?", [saved.id, userID]);
                        }
                        return saved.id;
                    })
                );

            return ProxyRepository.of({
                list: Effect.fn("ProxyRepository.list")((userID: number | null) =>
                    proxies.find(sqlite, "user_id = ?", [userID])
                ),
                add: Effect.fn("ProxyRepository.add")(
                    (proxy: ProxyDefinition, applyExisting: boolean, userID: number | null) =>
                        save(
                            `INSERT INTO proxy (protocol, host, port, auth, username, password, active, "default", user_id)
                         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`,
                            [...valuesOf(proxy), userID],
                            proxy,
                            applyExisting,
                            userID
                        )
                ),
                change: Effect.fn("ProxyRepository.change")(
                    (id: typeof SentID.Type, proxy: ProxyDefinition, applyExisting: boolean, userID: number | null) =>
                        save(
                            `UPDATE proxy SET protocol = ?, host = ?, port = ?, auth = ?, username = ?, password = ?,
                             active = ?, "default" = ? WHERE id = ? AND user_id = ? RETURNING id`,
                            [...valuesOf(proxy), id, userID],
                            proxy,
                            applyExisting,
                            userID
                        )
                ),
                delete: Effect.fn("ProxyRepository.delete")((id: typeof SentID.Type, userID: number | null) =>
                    sqlite.transaction(
                        Effect.gen(function* () {
                            const own = "SELECT 1 AS found FROM proxy WHERE id = ? AND user_id = ?";
                            if (!(yield* findsRow(sqlite, own, [id, userID]))) {
                                return yield* notFound;
                            }
                            yield* sqlite.exec("UPDATE monitor SET proxy_id = NULL WHERE proxy_id = ?", [id]);
                            yield* sqlite.exec("DELETE FROM proxy WHERE id = ?", [id]);
                        })
                    )
                ),
                ofMonitors: monitors.find(sqlite),
            });
        })
    );
}
