import * as Effect from "effect/Effect";

interface Steps<Monitor, E, R> {
    readonly stop: (monitor: Monitor) => Effect.Effect<unknown, E, R>;
    readonly clear: Effect.Effect<unknown, E, R>;
    readonly restart: (monitor: Monitor) => Effect.Effect<unknown, E, R>;
}

/**
 * Clears while the active monitors are stopped, and starts all of them again, also after a step has failed. The failure
 * of the clearing counts before that of a restart.
 */
export const clearWithStoppedMonitors = Effect.fnUntraced(function* <Monitor extends { active: unknown }, E, R>(
    monitors: ReadonlyArray<Monitor>,
    { stop, clear, restart }: Steps<Monitor, E, R>
) {
    const running = monitors.filter(({ active }) => Number(active) === 1);
    const cleared = yield* Effect.exit(Effect.andThen(Effect.forEach(running, stop, { discard: true }), clear));
    const restarts = yield* Effect.forEach(running, (monitor) => Effect.exit(restart(monitor)), {
        concurrency: "unbounded",
    });
    yield* cleared;
    yield* Effect.forEach(restarts, (restarted) => restarted, { discard: true });
});
