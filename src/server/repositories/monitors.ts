import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { findUnknownColumn } from "@/db/schema/column-metadata";
import { otherOwnerSql } from "@/server/account-ownership";
import type { OwnedTable } from "@/server/account-ownership";
import { findChange } from "@/server/monitor-edit";
import type { MonitorFields } from "@/server/monitor-fields";
import { lineage } from "@/server/monitor-tree";
import { FoundRow, IdRow } from "@/server/repositories/stored-table";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";
import { normalizeRowForStore } from "@/server/sqlite-model-hydration";
import type { ModelRow } from "@/server/sqlite-model-hydration";
import { usesDockerTls } from "@/util/docker-url";

/** The monitor would use something that is missing or that its account may not use. */
export class MonitorReferenceRefused extends Schema.TaggedError<MonitorReferenceRefused>()("MonitorReferenceRefused", {
    message: Schema.String,
    /** The message is a key of the translations. */
    msgi18n: Schema.optional(Schema.Boolean),
}) {}

/** What a monitor uses. One that is missing here is not checked. */
export interface MonitorReferences {
    readonly docker_host?: unknown;
    readonly remote_browser?: unknown;
    readonly parent?: unknown;
    /** A proxy that the monitor did not use before. */
    readonly newProxyId?: unknown;
    /** An edit without it keeps the linked notifications. */
    readonly notificationIDList?: MonitorFields["notificationIDList"];
}

export interface EditedMonitor {
    readonly id: number;
    readonly monitor: ModelRow;
    /** The monitor before the edit. */
    readonly previous: ModelRow;
    /** The columns of the sent fields. */
    readonly sentColumns: Array<string>;
}

const TypeRow = Schema.Struct({ type: Schema.Unknown });
const DockerHostRow = Schema.Struct({ docker_type: Schema.Unknown, docker_daemon: Schema.Unknown });

function selectedNotificationIDs(selection: MonitorReferences["notificationIDList"]) {
    const notificationIDs = Object.entries(selection ?? {})
        .filter(([, selected]) => selected)
        .map(([notificationID]) => Number(notificationID))
        .filter((notificationID) => Number.isSafeInteger(notificationID) && notificationID > 0);
    return [...new Set(notificationIDs)];
}

const isSet = (value: unknown) => value !== null && value !== undefined;

const refuse = (message: string) => Effect.fail(new MonitorReferenceRefused({ message }));

/** The names go into the statement, so a name that is no column is a bug and ends the request. */
const columnsOf = (row: ModelRow) => {
    const names = Object.keys(row);
    const unknown = findUnknownColumn("monitor", names);
    return unknown === undefined
        ? Effect.succeed(names)
        : Effect.die(new Error(`Refusing to store unknown column monitor.${unknown}`));
};

/** The monitors of each account, with their links to notifications. */
export class MonitorRepository extends Context.Service<
    MonitorRepository,
    {
        /** The type of a monitor of the account. A missing monitor and one of another account have none. */
        findType(monitorID: number | string | null, userID: number): Effect.Effect<Option.Option<unknown>, SqliteError>;
        /** `add` and `edit` check this again, because something may be gone or changed since. A new monitor has no ID. */
        check(
            references: MonitorReferences,
            userID: number,
            monitorID: number | null
        ): Effect.Effect<void, MonitorReferenceRefused | SqliteError>;
        /** The caller has checked the values of the monitor. */
        add(
            monitor: ModelRow,
            references: MonitorReferences,
            userID: number
        ): Effect.Effect<number, MonitorReferenceRefused | SqliteError>;
        /** Writes only what the edit changes. A group that becomes another type releases its monitors. */
        edit(
            edited: EditedMonitor,
            references: MonitorReferences,
            userID: number
        ): Effect.Effect<void, MonitorReferenceRefused | SqliteError>;
    }
>()("iglo.monitor/repositories/MonitorRepository") {
    static readonly layer = Layer.effect(
        MonitorRepository,
        Effect.gen(function* () {
            const sqlite = yield* Sqlite;

            // Not `findsRow`, which takes the write lock.
            const exists = (sql: string, params: Array<unknown>) =>
                Effect.map(sqlite.getAll(FoundRow, sql, params), (rows) => rows.length > 0);

            /**
             * Whether the account may use a row. A missing row counts as one of another account: that account could
             * create it before the monitor is saved. IDs are never used again, so the answer stays true for a row that
             * exists.
             */
            const canUse = Effect.fnUntraced(function* (table: OwnedTable, id: unknown, userID: number) {
                return (
                    (yield* exists(`SELECT 1 AS found FROM "${table}" WHERE id = ?`, [id])) &&
                    !(yield* exists(otherOwnerSql(table), [userID, id]))
                );
            });

            /** Old databases may link a monitor to a deleted notification. Such a monitor can still be saved. */
            const hasDeadLink = (monitorID: number | null, notificationID: number) =>
                exists(
                    `SELECT 1 AS found FROM monitor_notification WHERE monitor_id = ? AND notification_id = ?
                     AND notification_id NOT IN (SELECT id FROM notification) LIMIT 1`,
                    [monitorID, notificationID]
                );

            const check = Effect.fnUntraced(function* (
                references: MonitorReferences,
                userID: number,
                monitorID: number | null
            ): Effect.fn.Return<void, MonitorReferenceRefused | SqliteError> {
                const { docker_host: dockerHost, remote_browser: remoteBrowser, parent, newProxyId } = references;
                if (isSet(dockerHost) && !(yield* canUse("docker_host", dockerHost, userID))) {
                    return yield* refuse("docker host not found");
                }
                // A check uses only a browser of the account, so one without an owner is refused here too.
                const ownBrowser = "SELECT 1 AS found FROM remote_browser WHERE id = ? AND user_id = ?";
                if (isSet(remoteBrowser) && !(yield* exists(ownBrowser, [remoteBrowser, userID]))) {
                    return yield* refuse("Remote browser not found");
                }
                if (
                    isSet(newProxyId) &&
                    !(Number.isInteger(newProxyId) && (yield* canUse("proxy", newProxyId, userID)))
                ) {
                    return yield* refuse("Assigned proxy is unavailable for this monitor");
                }
                if (isSet(parent) && !(yield* canUse("monitor", parent, userID))) {
                    return yield* refuse("Invalid Monitor Group");
                }
                for (const notificationID of selectedNotificationIDs(references.notificationIDList)) {
                    if (
                        !(yield* canUse("notification", notificationID, userID)) &&
                        !(yield* hasDeadLink(monitorID, notificationID))
                    ) {
                        // The same answer for a notification of another account, so it gives nothing away.
                        return yield* new MonitorReferenceRefused({ message: "notificationNotFound", msgi18n: true });
                    }
                }
            });

            /** Refuses a parent that does not exist or that would make the monitor its own ancestor. */
            const checkParent = Effect.fnUntraced(function* (
                parent: unknown,
                monitorID: number | null
            ): Effect.fn.Return<void, MonitorReferenceRefused | SqliteError> {
                // SQLite compares the ID as it would store it, so a string cannot get past this.
                const allowed = `SELECT 1 AS found FROM monitor WHERE id = ? AND ? NOT IN ${lineage("?")}`;
                if (isSet(parent) && !(yield* exists(allowed, [parent, monitorID ?? 0, parent]))) {
                    return yield* refuse("Invalid Monitor Group");
                }
            });

            /** A choice that the form hides, because the Docker host has no TLS, must not count once the host gets TLS. */
            const clearUnusedIgnoreTls = Effect.fnUntraced(function* (row: ModelRow) {
                if (row.type !== "docker") {
                    return row;
                }
                const [host] = yield* sqlite.getAll(
                    DockerHostRow,
                    "SELECT docker_type, docker_daemon FROM docker_host WHERE id = ?",
                    [row.docker_host ?? null]
                );
                const usesTls =
                    host !== undefined && usesDockerTls(String(host.docker_type), String(host.docker_daemon));
                return usesTls ? row : { ...row, ignore_tls: false };
            });

            /** Keeps the links that stay, so that they keep their IDs. */
            const linkNotifications = Effect.fnUntraced(function* (
                monitorID: number,
                selection: MonitorReferences["notificationIDList"]
            ) {
                const selected = JSON.stringify(selectedNotificationIDs(selection));
                yield* sqlite.exec(
                    `DELETE FROM monitor_notification WHERE monitor_id = ? AND id NOT IN (
                         SELECT MIN(id) FROM monitor_notification
                         WHERE monitor_id = ? AND notification_id IN (SELECT value FROM json_each(?))
                         GROUP BY notification_id
                     )`,
                    [monitorID, monitorID, selected]
                );
                yield* sqlite.exec(
                    `INSERT INTO monitor_notification (monitor_id, notification_id)
                     SELECT ?, value FROM json_each(?) WHERE value NOT IN (
                         SELECT notification_id FROM monitor_notification WHERE monitor_id = ?
                     ) ORDER BY key`,
                    [monitorID, selected, monitorID]
                );
            });

            return MonitorRepository.of({
                findType: Effect.fn("MonitorRepository.findType")((monitorID: number | string | null, userID: number) =>
                    Effect.map(
                        sqlite.getAll(TypeRow, "SELECT type FROM monitor WHERE id = ? AND user_id = ?", [
                            monitorID,
                            userID,
                        ]),
                        ([monitor]) => (monitor === undefined ? Option.none() : Option.some(monitor.type))
                    )
                ),
                check: Effect.fn("MonitorRepository.check")(check),
                add: Effect.fn("MonitorRepository.add")(
                    (monitor: ModelRow, references: MonitorReferences, userID: number) =>
                        sqlite.transaction(
                            Effect.gen(function* () {
                                yield* checkParent(references.parent, null);
                                yield* check(references, userID, null);
                                const row = yield* clearUnusedIgnoreTls(normalizeRowForStore("monitor", monitor));
                                const columns = yield* columnsOf(row);
                                const [{ id }] = yield* sqlite.query(
                                    IdRow,
                                    `INSERT INTO monitor (${columns.map((column) => `"${column}"`).join(", ")})
                                     VALUES (${columns.map(() => "?").join(", ")}) RETURNING id`,
                                    columns.map((column) => row[column])
                                );
                                yield* linkNotifications(id, references.notificationIDList);
                                return id;
                            })
                        )
                ),
                edit: Effect.fn("MonitorRepository.edit")(
                    (
                        { id, monitor, previous, sentColumns }: EditedMonitor,
                        references: MonitorReferences,
                        userID: number
                    ) =>
                        // One transaction, so that two edits at once cannot complete a loop of groups.
                        sqlite.transaction(
                            Effect.gen(function* () {
                                yield* checkParent(references.parent, id);
                                yield* check(references, userID, id);
                                const row = yield* clearUnusedIgnoreTls(normalizeRowForStore("monitor", monitor));
                                const change = findChange(row, previous, sentColumns);
                                const columns = yield* columnsOf(change);
                                if (columns.length > 0) {
                                    yield* sqlite.exec(
                                        `UPDATE monitor SET ${columns.map((column) => `"${column}" = ?`).join(", ")}
                                         WHERE id = ?`,
                                        [...columns.map((column) => change[column]), id]
                                    );
                                }
                                // Only a group has monitors below it.
                                if (previous.type === "group" && row.type !== "group") {
                                    yield* sqlite.exec("UPDATE monitor SET parent = NULL WHERE parent = ?", [id]);
                                }
                                if (references.notificationIDList !== undefined) {
                                    yield* linkNotifications(id, references.notificationIDList);
                                }
                            })
                        )
                ),
            });
        })
    );
}
