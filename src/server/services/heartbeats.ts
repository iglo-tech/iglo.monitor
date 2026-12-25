import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HeartbeatRepository } from "@/server/repositories/heartbeats";
import type { HeartbeatsNotOwned, NewBeat, RecordedBeat, StoredBeat } from "@/server/repositories/heartbeats";
import { Sqlite } from "@/server/services/sqlite";
import type { SqliteError } from "@/server/services/sqlite";
import { Uptime } from "@/server/uptime";
import type { ChartPoint, UptimeStats, UptimeUnit } from "@/server/uptime";

const MAX_CACHED = 10_000;

/** What the work of a turn can do with the beats of its monitor. */
export interface BeatsInTurn {
    readonly latest: Effect.Effect<StoredBeat | undefined, SqliteError>;
    /** Stores a beat with its statistics, all or nothing. It leaves the object as it is. */
    record(beat: NewBeat): Effect.Effect<RecordedBeat, SqliteError>;
}

/** The beats of each monitor in their order, and its uptime in memory. */
export class Heartbeats extends Context.Service<
    Heartbeats,
    {
        /**
         * Runs `work` in the turn of a monitor, in the order of the calls. Different monitors never wait for each other.
         * A failure, a defect or an interruption ends the turn, and a call that is interrupted while it waits never
         * starts. There is no time limit, and no transaction around the work.
         *
         * Inside it, another turn of the same monitor waits forever, also `clearMonitor` and `clearAll`. Take this turn
         * last: nothing inside may wait for `MonitorLifecycle` or `DatabaseMaintenance`, which can wait for this turn.
         */
        exclusively<A, E, R>(
            monitorID: number,
            work: (beats: BeatsInTurn) => Effect.Effect<A, E, R>
        ): Effect.Effect<A, E, R>;
        /** The beat with the latest time. */
        latest(monitorID: number): Effect.Effect<StoredBeat | undefined, SqliteError>;
        stats(monitorID: number): Effect.Effect<UptimeStats, SqliteError>;
        /** The points of the last `count` units, the newest first. */
        chart(
            monitorID: number,
            unit: UptimeUnit,
            count: number
        ): Effect.Effect<ReadonlyArray<ChartPoint>, SqliteError>;
        /** Deletes the beats and statistics of a monitor in its turn. */
        clearMonitor(userID: number | null, monitorID: number): Effect.Effect<void, HeartbeatsNotOwned | SqliteError>;
        /** The same for every monitor of the account, in the turns of all of them. */
        clearAll(userID: number | null): Effect.Effect<void, SqliteError>;
        /** Forgets the uptime in memory, because the stored statistics were changed elsewhere. */
        readonly reset: Effect.Effect<void>;
    }
>()("iglo.monitor/services/Heartbeats") {
    static readonly layerWithLimit = (maxCached: number) =>
        Layer.effect(
            Heartbeats,
            Effect.gen(function* () {
                const sqlite = yield* Sqlite;
                const repository = yield* HeartbeatRepository;
                /** The one that was used last is at the end. */
                const cache = new Map<number, Uptime>();
                /** The calls that wait, for each monitor whose turn is taken. */
                const turns = new Map<number, Array<Deferred.Deferred<void>>>();

                const endTurn = (monitorID: number) =>
                    Effect.suspend(() => {
                        const next = turns.get(monitorID)?.shift();
                        if (next) {
                            return Deferred.succeed(next, undefined);
                        }
                        turns.delete(monitorID);
                        return Effect.void;
                    });

                const inTurn = <A, E, R>(monitorID: number, work: Effect.Effect<A, E, R>) =>
                    Effect.uninterruptibleMask((restore) =>
                        Effect.suspend(() => {
                            const waiting = turns.get(monitorID);
                            if (!waiting) {
                                turns.set(monitorID, []);
                                return Effect.ensuring(restore(work), endTurn(monitorID));
                            }
                            const turn = Deferred.makeUnsafe<void>();
                            waiting.push(turn);
                            return Effect.ensuring(
                                restore(Effect.andThen(Deferred.await(turn), work)),
                                Effect.suspend(() => {
                                    const position = waiting.indexOf(turn);
                                    if (position === -1) {
                                        return endTurn(monitorID);
                                    }
                                    waiting.splice(position, 1);
                                    return Effect.void;
                                })
                            );
                        })
                    );

                const remember = (monitorID: number, uptime: Uptime) => {
                    cache.delete(monitorID);
                    cache.set(monitorID, uptime);
                    const [oldest] = cache.keys();
                    if (cache.size > maxCached && oldest !== undefined) {
                        cache.delete(oldest);
                    }
                };

                /** Runs inside a transaction, so that no write comes between reading the statistics and keeping them. */
                const load = Effect.fnUntraced(function* (monitorID: number, now: number) {
                    const cached = cache.get(monitorID);
                    const uptime = cached ?? new Uptime(yield* repository.loadStats(monitorID, now));
                    yield* sqlite.afterCommit(() => remember(monitorID, uptime));
                    return uptime;
                });

                const uptimeOf = (monitorID: number, now: number) =>
                    Effect.suspend(() => {
                        const cached = cache.get(monitorID);
                        if (!cached) {
                            return sqlite.readTransaction(load(monitorID, now));
                        }
                        remember(monitorID, cached);
                        return Effect.succeed(cached);
                    });

                const record = Effect.fnUntraced(function* (monitorID: number, beat: NewBeat) {
                    const now = yield* Clock.currentTimeMillis;
                    const endTime = new Date(now).toISOString().replace("T", " ").replace("Z", "");
                    return yield* sqlite.transaction(
                        Effect.gen(function* () {
                            const uptime = yield* load(monitorID, now);
                            const { change, commit } = uptime.stage(
                                beat.status,
                                Number.parseFloat(String(beat.ping)),
                                now
                            );
                            const id = yield* repository.add(monitorID, beat, endTime, change);
                            yield* sqlite.afterCommit(commit);
                            return { ...beat, id, monitor_id: monitorID, end_time: endTime };
                        })
                    );
                });

                return Heartbeats.of({
                    exclusively: (monitorID, work) =>
                        inTurn(
                            monitorID,
                            Effect.suspend(() =>
                                work({
                                    latest: repository.latest(monitorID),
                                    record: (beat) => record(monitorID, beat),
                                })
                            )
                        ),
                    latest: (monitorID) => repository.latest(monitorID),
                    stats: Effect.fnUntraced(function* (monitorID: number) {
                        const now = yield* Clock.currentTimeMillis;
                        return (yield* uptimeOf(monitorID, now)).stats(now);
                    }),
                    chart: Effect.fn("Heartbeats.chart")(function* (
                        monitorID: number,
                        unit: UptimeUnit,
                        count: number
                    ) {
                        const now = yield* Clock.currentTimeMillis;
                        return (yield* uptimeOf(monitorID, now)).points(unit, count, now);
                    }),
                    clearMonitor: Effect.fn("Heartbeats.clearMonitor")(function* (
                        userID: number | null,
                        monitorID: number
                    ) {
                        // Another account must not wait for the turn, which would tell it that the monitor exists.
                        yield* repository.requireOwner(userID, monitorID);
                        yield* inTurn(
                            monitorID,
                            sqlite.transaction(
                                Effect.andThen(
                                    repository.clearMonitor(userID, monitorID),
                                    sqlite.afterCommit(() => cache.delete(monitorID))
                                )
                            )
                        );
                    }),
                    clearAll: Effect.fn("Heartbeats.clearAll")(function* (userID: number | null) {
                        const monitorIDs = yield* repository.monitorsOf(userID);
                        const clear = sqlite.transaction(
                            Effect.gen(function* () {
                                yield* repository.clearAll(userID);
                                const cleared = yield* repository.monitorsOf(userID);
                                yield* sqlite.afterCommit(() => cleared.forEach((id) => cache.delete(id)));
                            })
                        );
                        // The turns are taken in the order of the IDs, so that two of these cannot block each other.
                        yield* monitorIDs.reduceRight((work, monitorID) => inTurn(monitorID, work), clear);
                    }),
                    reset: Effect.sync(() => cache.clear()),
                });
            })
        );

    static readonly layer = Heartbeats.layerWithLimit(MAX_CACHED);
}
