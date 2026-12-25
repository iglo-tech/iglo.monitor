import * as Effect from "effect/Effect";
import { clearWithStoppedMonitors } from "@/server/monitor-clear";

const step = (run: () => Promise<void>) => Effect.tryPromise({ try: run, catch: (error) => error });

/** Clears with steps that are promises. It fails with the same value as the step. */
export function clearStopped<Monitor extends { active: unknown }>(
    monitors: ReadonlyArray<Monitor>,
    stop: (monitor: Monitor) => Promise<void>,
    clear: () => Promise<void>,
    restart: (monitor: Monitor) => Promise<void>
) {
    return Effect.runPromise(
        clearWithStoppedMonitors(monitors, {
            stop: (monitor) => step(() => stop(monitor)),
            clear: step(clear),
            restart: (monitor) => step(() => restart(monitor)),
        })
    );
}
