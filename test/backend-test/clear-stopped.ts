import * as Effect from "effect/Effect";
import { clearWithStoppedMonitors } from "@/server/monitor-clear";
import { legacyRequest } from "@/server/socket-session";

/** Clears with steps that are promises. It fails with the same value as the step. */
export function clearStopped<Monitor extends { active: unknown }>(
    monitors: ReadonlyArray<Monitor>,
    stop: (monitor: Monitor) => Promise<void>,
    clear: () => Promise<void>,
    restart: (monitor: Monitor) => Promise<void>
) {
    return Effect.runPromise(
        clearWithStoppedMonitors(monitors, {
            stop: (monitor) => legacyRequest(() => stop(monitor)),
            clear: legacyRequest(clear),
            restart: (monitor) => legacyRequest(() => restart(monitor)),
        }).pipe(Effect.catch(({ cause }) => Effect.die(cause)))
    );
}
