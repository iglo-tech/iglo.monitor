import * as Effect from "effect/Effect";
import type { MaintenanceHost } from "@/server/maintenance/maintenance";

/** Runs the jobs of a maintenance without a server and a database. */
export const detachedHost = (publish = () => {}): MaintenanceHost => ({
    serverTimezone: Effect.succeed("UTC"),
    publish: () => Effect.sync(publish),
    saveOpening: () => Effect.void,
    run: async (work) => Effect.runPromise(work),
});
