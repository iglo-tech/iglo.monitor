import * as Effect from "effect/Effect";
import type { ManagedRuntime } from "effect/ManagedRuntime";
import type { StoredBeat } from "@/server/repositories/heartbeats";
import { Heartbeats } from "@/server/services/heartbeats";
import type { BeatsInTurn } from "@/server/services/heartbeats";
import type { SQLiteStore } from "@/server/sqlite-store";

type Runtime = Pick<ManagedRuntime<Heartbeats, unknown>, "runPromise">;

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

    /** The ID may be text, because the login takes it from the keys of the monitor list. */
    stats(monitorID: number | string) {
        return this.#runtime.runPromise(Heartbeats.use((heartbeats) => heartbeats.stats(Number(monitorID))));
    }

    reset() {
        return this.#runtime.runPromise(Heartbeats.use(({ reset }) => reset));
    }
}
