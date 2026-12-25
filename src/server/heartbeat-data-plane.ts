import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import type { ManagedRuntime } from "effect/ManagedRuntime";
import { HeartbeatRepository } from "@/server/repositories/heartbeats";
import type { SentMonitorID, SentNumber, StoredBeat } from "@/server/repositories/heartbeats";
import { Heartbeats } from "@/server/services/heartbeats";
import type { BeatsInTurn } from "@/server/services/heartbeats";
import type { SQLiteStore } from "@/server/sqlite-store";

type Runtime = Pick<ManagedRuntime<Heartbeats | HeartbeatRepository, unknown>, "runPromise">;

/** The fields of a heartbeat model that a check fills in. */
interface BeatModel {
    id?: number;
    monitor_id: number;
    status: number;
    time: string;
    important: boolean | number;
    msg?: string | null;
    ping?: number | null;
    duration?: number;
    downCount?: number;
    retries?: number;
    response?: string | null;
    end_time?: string;
}

/** The heartbeats for Promise code that is not rewritten yet (#112, #115). */
export class HeartbeatDataPlane {
    readonly store: SQLiteStore;
    readonly #runtime: Runtime;
    readonly #turns = new Map<number, BeatsInTurn>();

    constructor(store: SQLiteStore, runtime: Runtime) {
        this.store = store;
        this.#runtime = runtime;
    }

    #models(rows: ReadonlyArray<StoredBeat>) {
        return this.store.hydrateModels("heartbeat", [...rows]);
    }

    /** Runs the operation in the turn of the monitor. Only `commitWrite` inside it can store a beat. */
    runOperation<T>(monitorID: number, operation: () => Promise<T>): Promise<T> {
        return this.#runtime.runPromise(
            Heartbeats.use((heartbeats) =>
                heartbeats.exclusively(monitorID, (beats) =>
                    Effect.ensuring(
                        Effect.suspend(() => {
                            this.#turns.set(monitorID, beats);
                            return Effect.promise(operation);
                        }),
                        Effect.sync(() => this.#turns.delete(monitorID))
                    )
                )
            )
        );
    }

    write(model: BeatModel) {
        return this.runOperation(model.monitor_id, () => this.commitWrite(model));
    }

    async commitWrite(model: BeatModel) {
        const beats = this.#turns.get(model.monitor_id);
        if (!beats) {
            throw new Error(`Monitor ${model.monitor_id} can store a heartbeat only in its turn`);
        }
        const { status, time, important, msg, ping, duration, downCount, retries, response } = model;
        const { id, end_time } = await this.#runtime.runPromise(
            beats.record({ status, time, important, msg, ping, duration, down_count: downCount, retries, response })
        );
        model.id = id;
        model.end_time = end_time;
    }

    async latest(monitorID: number) {
        const beat = await this.#runtime.runPromise(Heartbeats.use((heartbeats) => heartbeats.latest(monitorID)));
        return beat ? (this.#models([beat])[0] ?? null) : null;
    }

    async list(monitorID: number, limit = 100) {
        return this.#models(
            await this.#runtime.runPromise(HeartbeatRepository.use((beats) => beats.list(monitorID, limit)))
        );
    }

    recentForOwner(userID: number | null, monitorID: SentMonitorID, period: SentNumber) {
        return this.#runtime.runPromise(
            Effect.flatMap(Clock.currentTimeMillis, (now) =>
                HeartbeatRepository.use((beats) => beats.recentForOwner(userID, monitorID, period, now))
            )
        );
    }

    /** The ID may be text, because the login takes it from the keys of the monitor list. */
    stats(monitorID: number | string) {
        return this.#runtime.runPromise(Heartbeats.use((heartbeats) => heartbeats.stats(Number(monitorID))));
    }

    importantCount(userID: number | null, monitorID?: SentMonitorID) {
        return this.#runtime.runPromise(
            HeartbeatRepository.use((beats) => beats.importantCount(userID, monitorID ?? null))
        );
    }

    async importantPage(
        userID: number | null,
        monitorID: SentMonitorID | undefined,
        offset: SentNumber,
        count: SentNumber
    ) {
        return this.#models(
            await this.#runtime.runPromise(
                HeartbeatRepository.use((beats) => beats.importantPage(userID, monitorID ?? null, offset, count))
            )
        );
    }

    clearEvents(userID: number | null, monitorID: SentMonitorID) {
        return this.#runtime.runPromise(HeartbeatRepository.use((beats) => beats.clearEvents(userID, monitorID)));
    }

    /** Waits for the turn of the monitor, so do not call it inside `runOperation`. */
    clearMonitor(userID: number | null, monitorID: number) {
        return this.#runtime.runPromise(Heartbeats.use((heartbeats) => heartbeats.clearMonitor(userID, monitorID)));
    }

    /** Waits for the turns of all monitors of the account, so do not call it inside `runOperation`. */
    clearAll(userID: number | null) {
        return this.#runtime.runPromise(Heartbeats.use((heartbeats) => heartbeats.clearAll(userID)));
    }

    reset() {
        return this.#runtime.runPromise(Heartbeats.use(({ reset }) => reset));
    }
}
