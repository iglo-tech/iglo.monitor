import * as Effect from "effect/Effect";
import type { AppRuntime } from "@/server/app-runtime";
import { jsonResponse, textResponse } from "@/server/bun-response";
import { makeDatabaseSnapshot, SnapshotError } from "@/server/database-snapshot";
import type { IgloMonitorServer } from "@/server/iglo-monitor-server";
import type { BackgroundJobs } from "@/server/jobs";
import { SessionRepository } from "@/server/repositories/sessions";
import { errorMessage } from "@/server/services/error-message";
import { Heartbeats } from "@/server/services/heartbeats";
import { KumaDatabase } from "@/server/services/kuma-database";
import { Maintenances } from "@/server/services/maintenances";
import { MonitorLifecycle } from "@/server/services/monitor-lifecycle";
import { SettingsStore } from "@/server/services/settings-store";
import type { SQLiteStoreContract } from "@/server/sqlite-store";

interface SnapshotContext {
    readonly runtime: Pick<AppRuntime, "runPromise">;
    readonly server: Pick<IgloMonitorServer, "initAfterDatabaseReady" | "jwtSecret"> & {
        getLoadedMonitorType(type: "real-browser"): { resetChrome(): Promise<void> } | null | undefined;
    };
    readonly backgroundJobs: Pick<BackgroundJobs, "start" | "stop">;
    readonly store: Pick<SQLiteStoreContract, "isOpen">;
    readonly sqlitePath: string;
    readonly disableFrameSameOrigin: boolean;
}

const legacy = <A>(work: () => Promise<A> | A) =>
    Effect.tryPromise({
        try: async () => work(),
        catch: (cause) => new SnapshotError({ message: errorMessage(cause), cause }),
    });

/** The same database comes back, so the monitors that ran go on. */
const pausing = () => {
    let resume: Effect.Effect<void, unknown> = Effect.void;
    return {
        stop: Effect.gen(function* () {
            resume = yield* MonitorLifecycle.use((lifecycle) => lifecycle.suspend());
        }),
        start: Effect.suspend(() => resume),
    };
};

/** The routes with which the browser tests save the database and put it back. Null for any other request. */
export function makeSnapshotRoutes(context: SnapshotContext) {
    const { runtime, server, backgroundJobs, store, sqlitePath, disableFrameSameOrigin } = context;
    const snapshot = makeDatabaseSnapshot({
        sqlitePath,
        connection: {
            isOpen: () => store.isOpen(),
            open: KumaDatabase.use(({ open }) => open),
            close: KumaDatabase.use(({ close }) => close),
        },
    });

    /** Another database comes, so nothing of this one may be kept. */
    const reloading = {
        stop: Effect.gen(function* () {
            yield* Effect.sync(() => backgroundJobs.stop());
            yield* MonitorLifecycle.use(({ unload }) => unload);
            // Only now, because the last checks still ask for the maintenances.
            yield* Maintenances.use(({ unload }) => unload);
            yield* legacy(() => server.getLoadedMonitorType("real-browser")?.resetChrome());
            yield* Heartbeats.use(({ reset }) => reset);
            yield* SettingsStore.use(({ forget }) => forget);
        }),
        start: Effect.gen(function* () {
            yield* SettingsStore.use(({ forget }) => forget);
            const secret = yield* SessionRepository.use(({ secret: stored }) => stored);
            server.jwtSecret = typeof secret?.value === "string" && secret.value !== "" ? secret.value : null;
            yield* legacy(() => server.initAfterDatabaseReady());
            yield* MonitorLifecycle.use(({ reload }) => reload);
            yield* legacy(() => backgroundJobs.start());
        }),
    };

    const answer = (text: string) => textResponse(text, { disableFrameSameOrigin });
    const routes = new Map<string, () => Promise<Response> | Response>([
        ["/_e2e/sqlite-snapshot-state", () => jsonResponse({ phase: snapshot.phase() }, { disableFrameSameOrigin })],
        [
            "/_e2e/take-sqlite-snapshot",
            () => runtime.runPromise(Effect.as(snapshot.take(pausing()), answer("Snapshot taken."))),
        ],
        [
            "/_e2e/restore-sqlite-snapshot",
            () => runtime.runPromise(Effect.as(snapshot.restore(reloading), answer("Snapshot restored."))),
        ],
    ]);

    return (request: Request) =>
        request.method === "GET" ? (routes.get(new URL(request.url).pathname)?.() ?? null) : null;
}

export type SnapshotRoutes = ReturnType<typeof makeSnapshotRoutes>;
