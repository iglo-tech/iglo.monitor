import { join } from "node:path";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { isHttpUrl, parseHttpUrl } from "@/server/http-client";
import { sentBeat } from "@/server/heartbeat-list";
import jwt from "@/server/jwt";
import { checkSettings } from "@/server/monitor-config";
import { MonitorID, SentID } from "@/server/monitor-id";
import { monitorJson, readRelations } from "@/server/monitor-json";
import { HeartbeatRepository } from "@/server/repositories/heartbeats";
import { MonitorRepository } from "@/server/repositories/monitors";
import { resolveCoreHttpProxy } from "@/server/proxy-validation";
import { legacyRequest, NoArguments, onRequest, RequestRefused } from "@/server/socket-session";
import type { SessionRuntime } from "@/server/socket-session";
import { describeEdited, sentColumns } from "@/server/monitor-edit";
import { decodeMonitorEdit, decodeNewMonitor, SentMonitor } from "@/server/monitor-fields";
import type { MonitorEdit, NewMonitor } from "@/server/monitor-fields";
import { findUnsavableSetting } from "@/server/monitor-json-settings";
import type { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { DomainExpiry, DomainUnsupported } from "@/server/services/domain-expiry";
import { logModule } from "@/server/services/logging";
import type { Maintenances } from "@/server/services/maintenances";
import { MonitorLifecycle } from "@/server/services/monitor-lifecycle";
import type { SQLiteStore } from "@/server/sqlite-store";

const HTTP_URL_MONITOR_TYPES = new Set(["http", "keyword", "json-query"]);

/** The monitor needs the scheme of a RabbitMQ node to build its address. */
function isNodeUrl(value: unknown): boolean {
    const url = typeof value === "string" ? URL.parse(value) : null;
    return url !== null && isHttpUrl(url);
}

const refuse = (message: string) => Effect.fail(new RequestRefused({ message }));

function checkJsonSettings(...saved: Parameters<typeof findUnsavableSetting>) {
    const problem = findUnsavableSetting(...saved);
    // The cause is what `editMonitor` writes to the log.
    return problem === null
        ? Effect.void
        : Effect.fail(new RequestRefused({ message: problem, cause: new Error(problem) }));
}

function checkUrls(monitor: { type: string; url?: unknown; rabbitmqNodes?: unknown }) {
    if (HTTP_URL_MONITOR_TYPES.has(monitor.type) && !(typeof monitor.url === "string" && parseHttpUrl(monitor.url))) {
        return refuse("Monitor URL must use HTTP or HTTPS");
    }
    if (
        monitor.type === "rabbitmq" &&
        Array.isArray(monitor.rabbitmqNodes) &&
        !monitor.rabbitmqNodes.every(isNodeUrl)
    ) {
        return refuse("RabbitMQ node URLs must use HTTP or HTTPS");
    }
    return Effect.void;
}

const decodeMonitorID = (sent: unknown) =>
    Effect.mapError(
        Schema.decodeUnknownEffect(MonitorID)(sent),
        () => new RequestRefused({ message: "Invalid monitor ID." })
    );

/** SQLite converts text to the number in it. */
const SentNumber = Schema.Union([Schema.Number, Schema.String]);

/** The part of a monitor that can name a domain. */
const DomainTarget = Schema.Struct({
    type: Schema.optionalKey(Schema.Unknown),
    url: Schema.optionalKey(Schema.Unknown),
    hostname: Schema.optionalKey(Schema.Unknown),
    grpcUrl: Schema.optionalKey(Schema.Unknown),
});

const isUnsupportedDomain = Schema.is(DomainUnsupported);

/** What the log says before and after a monitor is deleted. */
function describeDeletion(isGroup: boolean, deleteChildren: boolean) {
    if (!isGroup) {
        return ["Delete Monitor", "Delete Monitor completed"] as const;
    }
    return deleteChildren
        ? (["Delete Group and Children", "Delete Monitor completed (group and children deleted)"] as const)
        : (["Delete Group (unlink children)", "Delete Monitor completed (group deleted, children unlinked)"] as const);
}

const descendantsOf = (monitorID: number) => MonitorRepository.use((repository) => repository.descendantIDs(monitorID));

export function monitorSocketHandler(
    socket: Parameters<typeof onRequest>[1],
    store: SQLiteStore,
    runtime: SessionRuntime<DomainExpiry | HeartbeatRepository | Maintenances | MonitorLifecycle | MonitorRepository>,
    server: IgloMonitorServer,
    screenshotDir: string
): void {
    const sendMonitors = (userID: number, ...monitorIDs: ReadonlyArray<number>) =>
        legacyRequest(() => server.sendUpdateMonitorIntoList({ userID }, ...monitorIDs));

    const sendDeleted = (userID: number, monitorID: number) =>
        legacyRequest(() => server.sendDeletedMonitor(userID, monitorID));

    /** Tells the clients and the scheduler that a group above these monitors was paused, resumed, edited or removed. */
    const refreshMonitors = Effect.fnUntraced(function* (userID: number, monitorIDs: ReadonlyArray<number>) {
        if (monitorIDs.length > 0) {
            yield* sendMonitors(userID, ...monitorIDs);
            yield* MonitorLifecycle.use((lifecycle) => lifecycle.refresh(monitorIDs));
        }
    });

    const checkProxy = (userID: number, monitor: { type: string; proxyId?: unknown; ignoreTls?: unknown }) =>
        resolveCoreHttpProxy(store, monitor.type, monitor.proxyId, userID, monitor.ignoreTls).pipe(
            Effect.mapError(({ message, cause }) => new RequestRefused({ message, cause }))
        );

    const addMonitor = Effect.fnUntraced(function* (userID: number, monitor: NewMonitor) {
        const repository = yield* MonitorRepository;
        const references = { ...monitor, newProxyId: monitor.proxyId };
        yield* checkUrls(monitor);
        yield* repository.check(references, userID, null);
        yield* checkProxy(userID, monitor);

        const { active } = monitor;
        const row = {
            ...sentColumns({ conditions: [], ...monitor }),
            ...(active !== undefined && { active }),
            user_id: userID,
        };
        yield* checkJsonSettings(row, monitor, null);
        const numbers = yield* checkSettings(row);

        const monitorID = yield* repository.add({ ...row, ...numbers }, references, userID);
        const told = yield* Effect.exit(sendMonitors(userID, monitorID));
        // It is stored as active, so it runs even if the client could not be told.
        if (active ?? true) {
            yield* MonitorLifecycle.use((lifecycle) => lifecycle.start(userID, monitorID));
        }
        yield* told;
        return monitorID;
    });

    /** Only in the turn of the monitor, because the change before may have edited or deleted it. */
    const saveEdit = Effect.fnUntraced(function* (userID: number, monitorID: number, monitor: MonitorEdit) {
        const repository = yield* MonitorRepository;
        const found = yield* repository.find(monitorID, userID);
        if (Option.isNone(found)) {
            return yield* refuse("You do not own this monitor.");
        }

        const previous = found.value;
        const sent = sentColumns(monitor);
        const row = { ...previous, ...sent };
        const { parent, notificationIDList } = monitor;
        const edited = { ...describeEdited(row, monitor, previous), parent, notificationIDList };
        yield* checkUrls(edited);
        yield* repository.check(edited, userID, monitorID);
        yield* checkProxy(userID, edited);
        yield* checkJsonSettings(row, monitor, previous);
        const numbers = yield* checkSettings(row);

        yield* repository.edit({ id: monitorID, monitor: { ...row, ...numbers }, previous, sent }, edited, userID);
        return previous;
    });

    const editMonitor = Effect.fnUntraced(function* (userID: number, monitorID: number, monitor: MonitorEdit) {
        const lifecycle = yield* MonitorLifecycle;
        const context = yield* Effect.context<MonitorRepository>();
        // An edit can unlink them, so they are read before it.
        const descendantIDs = yield* descendantsOf(monitorID);
        yield* lifecycle.change(userID, monitorID, ({ restart }) =>
            Effect.gen(function* () {
                const previous = yield* saveEdit(userID, monitorID, monitor);
                if (previous.active) {
                    yield* restart;
                }
                yield* sendMonitors(userID, monitorID);
            }).pipe(Effect.provideContext(context))
        );
        yield* refreshMonitors(userID, descendantIDs);
    });

    /** Returns the children that have to be deleted before the group, or null if the monitor is deleted. */
    const deleteUnlessParent = Effect.fnUntraced(function* <E>(
        userID: number,
        monitorID: number,
        deleteChildren: boolean,
        remove: Effect.Effect<void, E>
    ) {
        const repository = yield* MonitorRepository;
        const isGroup = Option.getOrNull(yield* repository.findType(monitorID, userID)) === "group";
        if (isGroup && deleteChildren) {
            if (yield* repository.hasUnsafeDescendant(monitorID)) {
                return yield* refuse(
                    `A monitor in this group has an ID outside 1 to ${Number.MAX_SAFE_INTEGER} and cannot be deleted.`
                );
            }
            return yield* repository.childIDs(monitorID);
        }
        if (isGroup) {
            const descendantIDs = yield* repository.descendantIDs(monitorID);
            yield* repository.releaseChildren(monitorID);
            yield* refreshMonitors(userID, descendantIDs);
        }
        yield* remove;
        return null;
    });

    const deleteMonitor = Effect.fnUntraced(function* (userID: number, monitorID: number, deleteChildren: boolean) {
        const lifecycle = yield* MonitorLifecycle;
        const context = yield* Effect.context<MonitorLifecycle | MonitorRepository>();
        // An edit that was sent before may still change the type, so only its turn can tell.
        const children = yield* lifecycle.change(userID, monitorID, ({ remove }) =>
            Effect.provideContext(deleteUnlessParent(userID, monitorID, deleteChildren, remove), context)
        );
        if (children !== null) {
            for (const id of children) {
                for (const removedID of yield* lifecycle.removeFromGroup(userID, monitorID, id)) {
                    yield* sendDeleted(userID, removedID);
                }
            }
            yield* lifecycle.remove(userID, monitorID);
        }
    });

    onRequest(
        runtime,
        socket,
        { event: "add", args: Schema.Tuple([SentMonitor]), invalid: "The form must be an object" },
        Effect.fnUntraced(
            function* (userID, [sent]) {
                const monitor = yield* decodeNewMonitor(sent);
                const monitorID = yield* addMonitor(userID, monitor);
                yield* Effect.logInfo(`Added Monitor: ${monitorID} User ID: ${userID}`);
                return { msg: "successAdded", msgi18n: true, monitorID };
            },
            (added, userID) =>
                Effect.tapError(added, () => Effect.logError(`Error adding Monitor. User ID: ${userID}`)),
            Effect.annotateLogs(logModule("monitor"))
        )
    );

    onRequest(
        runtime,
        socket,
        { event: "editMonitor", args: Schema.Tuple([SentMonitor]), invalid: "Invalid monitor ID." },
        Effect.fnUntraced(
            function* (userID, [sent]) {
                const monitorID = yield* decodeMonitorID(sent.id);
                const edit = yield* decodeMonitorEdit(sent);
                // Not for a refused field above. Its name comes from the client and does not belong in the log.
                yield* Effect.tapError(editMonitor(userID, monitorID, edit), (error) =>
                    Effect.logError(error._tag === "RequestRefused" ? (error.cause ?? error) : error)
                );
                return { msg: "Saved.", msgi18n: true, monitorID };
            },
            Effect.annotateLogs(logModule("monitor"))
        )
    );

    onRequest(
        runtime,
        socket,
        { event: "getMonitorList", args: NoArguments },
        Effect.fnUntraced(
            function* (userID) {
                yield* legacyRequest(() => server.sendMonitorList({ userID })).pipe(
                    Effect.tapError(({ cause }) => Effect.logError(cause))
                );
                return {};
            },
            Effect.annotateLogs(logModule("monitor"))
        )
    );

    onRequest(
        runtime,
        socket,
        { event: "getMonitor", args: Schema.Tuple([SentID]) },
        Effect.fnUntraced(
            function* (userID, [monitorID]) {
                yield* Effect.logInfo(`Get Monitor: ${monitorID} User ID: ${userID}`);
                const monitor = yield* MonitorRepository.use((repository) => repository.find(monitorID, userID));
                if (Option.isNone(monitor)) {
                    // The same answer for a monitor of another account, which the account must not learn about.
                    return { ok: false, msg: "monitorNotFound", msgi18n: true };
                }
                const relations = yield* readRelations([monitor.value.id]);
                return { ok: true, monitor: monitorJson(monitor.value, relations, true) };
            },
            Effect.annotateLogs(logModule("monitor"))
        )
    );

    onRequest(
        runtime,
        socket,
        { event: "getMonitorScreenshot", args: Schema.Tuple([SentID]), refusal: () => ({ ok: false }) },
        Effect.fnUntraced(function* (userID, [monitorID]) {
            const type = yield* MonitorRepository.use((repository) => repository.findType(monitorID, userID));
            if (Option.getOrNull(type) !== "real-browser") {
                return { ok: false };
            }
            const screenshot = yield* legacyRequest(() => {
                const filename = `${jwt.sign(Number(monitorID), server.jwtSecret)}.png`;
                return Bun.file(join(screenshotDir, filename)).bytes();
            });
            return { ok: true, image: `data:image/png;base64,${screenshot.toBase64()}` };
        })
    );

    onRequest(
        runtime,
        socket,
        {
            event: "checkDomain",
            args: Schema.Tuple([DomainTarget]),
            refusal: (error) => ({
                ok: false,
                msg: error.message,
                msgi18n: isUnsupportedDomain(error),
                meta: isUnsupportedDomain(error) ? error.meta : {},
            }),
        },
        (_userID, [target]) => DomainExpiry.use((domains) => domains.support(target))
    );

    onRequest(
        runtime,
        socket,
        { event: "getMonitorBeats", args: Schema.Tuple([SentID, Schema.NullOr(SentNumber)]) },
        Effect.fnUntraced(
            function* (userID, [monitorID, period]) {
                yield* Effect.logInfo(`Get Monitor Beats: ${monitorID} User ID: ${userID}`);
                if (period === null) {
                    return yield* refuse("Invalid period.");
                }
                const now = yield* Clock.currentTimeMillis;
                const beats = yield* HeartbeatRepository;
                return { data: yield* beats.recentForOwner(userID, monitorID, period, now) };
            },
            Effect.annotateLogs(logModule("monitor"))
        )
    );

    const changeActive = (method: "start" | "pause", msg: string) =>
        Effect.fnUntraced(function* (userID: number, [monitorID]: readonly [number]) {
            const lifecycle = yield* MonitorLifecycle;
            yield* lifecycle[method](userID, monitorID, sendMonitors(userID, monitorID));
            yield* refreshMonitors(userID, yield* descendantsOf(monitorID));
            return { msg, msgi18n: true };
        });

    onRequest(
        runtime,
        socket,
        { event: "resumeMonitor", args: Schema.Tuple([MonitorID]), invalid: "Invalid monitor ID." },
        changeActive("start", "successResumed")
    );

    onRequest(
        runtime,
        socket,
        { event: "pauseMonitor", args: Schema.Tuple([MonitorID]), invalid: "Invalid monitor ID." },
        changeActive("pause", "successPaused")
    );

    onRequest(
        runtime,
        socket,
        {
            event: "deleteMonitor",
            args: Schema.Tuple([MonitorID, Schema.optionalKey(Schema.Unknown)]),
            invalid: "Invalid monitor ID.",
            isLastOptional: true,
            afterReply: (userID, [monitorID]) => sendDeleted(userID, monitorID),
        },
        Effect.fnUntraced(function* (userID, [monitorID, sentChoice]) {
            const deleteChildren = Boolean(sentChoice);
            const type = yield* MonitorRepository.use((repository) => repository.findType(monitorID, userID));
            if (Option.isNone(type)) {
                // The client that asked may still show it.
                yield* legacyRequest(() => server.sendDeleteMonitorFromList({ userID }, monitorID));
                return yield* refuse("You do not own this monitor.");
            }

            const [action, result] = describeDeletion(type.value === "group", deleteChildren);
            yield* Effect.annotateLogs(
                Effect.logInfo(`${action}: ${monitorID} User ID: ${userID}`),
                logModule("manage")
            );
            const [duration] = yield* Effect.timed(deleteMonitor(userID, monitorID, deleteChildren));
            yield* Effect.annotateLogs(
                Effect.logInfo(`${result} in: ${Math.round(Duration.toMillis(duration))} ms`),
                logModule("DB")
            );
            return { msg: "successDeleted", msgi18n: true };
        })
    );

    onRequest(
        runtime,
        socket,
        { event: "monitorImportantHeartbeatListCount", args: Schema.Tuple([SentID]) },
        (userID, [monitorID]) =>
            Effect.map(
                HeartbeatRepository.use((beats) => beats.importantCount(userID, monitorID)),
                (count) => ({ count })
            )
    );

    onRequest(
        runtime,
        socket,
        { event: "monitorImportantHeartbeatListPaged", args: Schema.Tuple([SentID, SentNumber, SentNumber]) },
        (userID, [monitorID, offset, count]) =>
            Effect.map(
                HeartbeatRepository.use((beats) => beats.importantPage(userID, monitorID, offset, count)),
                (page) => ({ data: page.map(sentBeat) })
            )
    );
}
