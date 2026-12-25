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
import { checkDescendantIDs } from "@/server/monitor-tree";
import { HeartbeatRepository } from "@/server/repositories/heartbeats";
import { MonitorRepository } from "@/server/repositories/monitors";
import type { RepositoryRuntime } from "@/server/app-runtime";
import { resolveCoreHttpProxy } from "@/server/proxy-validation";
import { legacyRequest, NoArguments, onRequest, RequestRefused } from "@/server/socket-session";
import { describeEdited, sentColumns } from "@/server/monitor-edit";
import { decodeMonitorEdit, decodeNewMonitor, SentMonitor } from "@/server/monitor-fields";
import type { MonitorEdit, NewMonitor } from "@/server/monitor-fields";
import { checkJsonSettings } from "@/server/monitor-json-settings";
import type { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { logModule } from "@/server/services/logging";
import type { MonitorLifecycleClient } from "@/server/services/monitor-lifecycle";
import type { Settings } from "@/server/settings";
import type { SQLiteStore } from "@/server/sqlite-store";
import TranslatableError from "@/server/translatable-error";

const HTTP_URL_MONITOR_TYPES = new Set(["http", "keyword", "json-query"]);

/** The monitor needs the scheme of a RabbitMQ node to build its address. */
function isNodeUrl(value: unknown): boolean {
    const url = typeof value === "string" ? URL.parse(value) : null;
    return url !== null && isHttpUrl(url);
}

function validateMonitorUrl(monitor: { type: string; url?: unknown; rabbitmqNodes?: unknown }): void {
    if (HTTP_URL_MONITOR_TYPES.has(monitor.type) && !(typeof monitor.url === "string" && parseHttpUrl(monitor.url))) {
        throw new Error("Monitor URL must use HTTP or HTTPS");
    }
    if (
        monitor.type === "rabbitmq" &&
        Array.isArray(monitor.rabbitmqNodes) &&
        !monitor.rabbitmqNodes.every(isNodeUrl)
    ) {
        throw new Error("RabbitMQ node URLs must use HTTP or HTTPS");
    }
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

/** What the log says before and after a monitor is deleted. */
function describeDeletion(isGroup: boolean, deleteChildren: boolean) {
    if (!isGroup) {
        return ["Delete Monitor", "Delete Monitor completed"] as const;
    }
    return deleteChildren
        ? (["Delete Group and Children", "Delete Monitor completed (group and children deleted)"] as const)
        : (["Delete Group (unlink children)", "Delete Monitor completed (group deleted, children unlinked)"] as const);
}

export function monitorSocketHandler(
    socket: Parameters<typeof onRequest>[1],
    store: SQLiteStore,
    runtime: RepositoryRuntime,
    server: IgloMonitorServer,
    settings: Settings,
    screenshotDir: string,
    monitors: Pick<MonitorLifecycleClient, "change" | "pause" | "refresh" | "remove" | "removeFromGroup" | "start">
): void {
    /** Tells the clients and the scheduler that a group above these monitors was paused, resumed, edited or removed. */
    async function refreshMonitors(userID: number | null, monitorIDs: ReadonlyArray<number>) {
        if (monitorIDs.length > 0) {
            await server.sendUpdateMonitorIntoList({ userID }, ...monitorIDs);
            await monitors.refresh(monitorIDs);
        }
    }

    async function addMonitor(userID: number, monitor: NewMonitor) {
        const references = { ...monitor, newProxyId: monitor.proxyId };
        validateMonitorUrl(monitor);
        await runtime.runPromise(MonitorRepository.use((repository) => repository.check(references, userID, null)));
        await resolveCoreHttpProxy(store, monitor.type, monitor.proxyId, userID, monitor.ignoreTls);

        const { active } = monitor;
        const row = {
            ...sentColumns({ conditions: [], ...monitor }),
            ...(active !== undefined && { active }),
            user_id: userID,
        };
        checkJsonSettings(row, monitor, null);
        const numbers = await runtime.runPromise(checkSettings(row));

        const monitorID = await runtime.runPromise(
            MonitorRepository.use((repository) => repository.add({ ...row, ...numbers }, references, userID))
        );
        try {
            await server.sendUpdateMonitorIntoList({ userID }, monitorID);
        } finally {
            // It is stored as active, so it runs even if the client could not be told.
            if (active ?? true) {
                await monitors.start(userID, monitorID);
            }
        }
        return monitorID;
    }

    async function editMonitor(userID: number, monitorID: number, monitor: MonitorEdit) {
        // An edit can unlink them, so they are read before it.
        const descendantIDs = await descendantsOf(monitorID);

        await monitors.change(userID, monitorID, async ({ restart }) => {
            const found = await runtime.runPromise(
                MonitorRepository.use((repository) => repository.find(monitorID, userID))
            );
            if (Option.isNone(found)) {
                throw new Error("You do not own this monitor.");
            }

            const previous = found.value;
            const sent = sentColumns(monitor);
            const row = { ...previous, ...sent };
            const { parent, notificationIDList } = monitor;
            const edited = { ...describeEdited(row, monitor, previous), parent, notificationIDList };
            validateMonitorUrl(edited);
            await runtime.runPromise(
                MonitorRepository.use((repository) => repository.check(edited, userID, monitorID))
            );
            await resolveCoreHttpProxy(store, edited.type, edited.proxyId, userID, edited.ignoreTls);
            checkJsonSettings(row, monitor, previous);
            const numbers = await runtime.runPromise(checkSettings(row));

            const change = { id: monitorID, monitor: { ...row, ...numbers }, previous, sent };
            await runtime.runPromise(MonitorRepository.use((repository) => repository.edit(change, edited, userID)));

            if (previous.active) {
                await restart();
            }
            await server.sendUpdateMonitorIntoList({ userID }, monitorID);
        });
        await refreshMonitors(userID, descendantIDs);
    }

    const descendantsOf = (monitorID: number) =>
        runtime.runPromise(MonitorRepository.use((repository) => repository.descendantIDs(monitorID)));

    async function deleteMonitor(userID: number, monitorID: number, deleteChildren: boolean) {
        // An edit that was sent before may still change the type, so only its turn can tell.
        const children = await monitors.change(userID, monitorID, async ({ remove }) => {
            const repository = await runtime.runPromise(MonitorRepository);
            const type = await runtime.runPromise(repository.findType(monitorID, userID));
            const isGroup = Option.getOrNull(type) === "group";
            if (isGroup && deleteChildren) {
                await checkDescendantIDs(store, monitorID);
                return await runtime.runPromise(repository.childIDs(monitorID));
            }
            if (isGroup) {
                const descendantIDs = await descendantsOf(monitorID);
                await runtime.runPromise(repository.releaseChildren(monitorID));
                await refreshMonitors(userID, descendantIDs);
            }
            await remove();
            return null;
        });
        if (children !== null) {
            for (const id of children) {
                for (const removedID of await monitors.removeFromGroup(userID, monitorID, id)) {
                    await server.sendDeletedMonitor(userID, removedID);
                }
            }
            await monitors.remove(userID, monitorID);
        }
    }

    onRequest(
        runtime,
        socket,
        { event: "add", args: Schema.Tuple([SentMonitor]), invalid: "The form must be an object" },
        Effect.fnUntraced(
            function* (userID, [sent]) {
                const monitor = yield* decodeNewMonitor(sent);
                const monitorID = yield* legacyRequest(() => addMonitor(userID, monitor));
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
                yield* legacyRequest(() => editMonitor(userID, monitorID, edit));
                return { msg: "Saved.", msgi18n: true, monitorID };
            },
            // A refused field has no cause. Its name comes from the client and does not belong in the log.
            Effect.tapError(({ cause }) => (cause === undefined ? Effect.void : Effect.logError(cause))),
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
                const relations = yield* readRelations([monitor.value.id], (id) => server.isMaintenanceOpen(id));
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
            refusal: ({ message, cause }) => ({
                ok: false,
                msg: message,
                msgi18n: cause instanceof TranslatableError,
                meta: cause instanceof TranslatableError ? cause.meta : {},
            }),
        },
        Effect.fnUntraced(function* (_userID, [{ type, ...target }]) {
            const { default: DomainExpiry } = yield* legacyRequest(() => import("@/server/domain-expiry"));
            const monitor = { ...target, type: typeof type === "string" ? type : "" };
            const { domain, tld } = yield* legacyRequest(() => DomainExpiry.checkSupport(monitor, settings));
            return { domain, tld };
        })
    );

    onRequest(
        runtime,
        socket,
        { event: "getMonitorBeats", args: Schema.Tuple([SentID, Schema.NullOr(SentNumber)]) },
        Effect.fnUntraced(
            function* (userID, [monitorID, period]) {
                yield* Effect.logInfo(`Get Monitor Beats: ${monitorID} User ID: ${userID}`);
                if (period === null) {
                    return yield* new RequestRefused({ message: "Invalid period." });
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
            const announce = () => server.sendUpdateMonitorIntoList({ userID }, monitorID);
            yield* legacyRequest(() => monitors[method](userID, monitorID, announce));
            yield* legacyRequest(async () => refreshMonitors(userID, await descendantsOf(monitorID)));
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
            afterReply: (userID, [monitorID]) => legacyRequest(() => server.sendDeletedMonitor(userID, monitorID)),
        },
        Effect.fnUntraced(function* (userID, [monitorID, sentChoice]) {
            const deleteChildren = Boolean(sentChoice);
            const type = yield* MonitorRepository.use((repository) => repository.findType(monitorID, userID));
            if (Option.isNone(type)) {
                // The client that asked may still show it.
                yield* legacyRequest(() => server.sendDeleteMonitorFromList({ userID }, monitorID));
                return yield* new RequestRefused({ message: "You do not own this monitor." });
            }

            const [action, result] = describeDeletion(type.value === "group", deleteChildren);
            yield* Effect.annotateLogs(
                Effect.logInfo(`${action}: ${monitorID} User ID: ${userID}`),
                logModule("manage")
            );
            const [duration] = yield* Effect.timed(
                legacyRequest(() => deleteMonitor(userID, monitorID, deleteChildren))
            );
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
