import * as Effect from "effect/Effect";
import { clearWithStoppedMonitors } from "@/server/monitor-clear";

interface StoppableMonitor {
    readonly active?: unknown;
    stop(): Promise<void>;
}

const step = (run: () => Promise<void>) => Effect.tryPromise({ try: run, catch: (error) => error });

/** Clears with steps that are promises. It fails with the same value as the step. */
export function clearStopped<Monitor extends StoppableMonitor>(
    monitors: ReadonlyArray<Monitor>,
    clear: () => Promise<void>,
    restart: (monitor: Monitor) => Promise<void>
) {
    return Effect.runPromise(
        clearWithStoppedMonitors(
            monitors.map((monitor) => ({ active: monitor.active, monitor })),
            {
                stop: ({ monitor }) => step(() => monitor.stop()),
                clear: step(clear),
                restart: ({ monitor }) => step(() => restart(monitor)),
            }
        )
    );
}
