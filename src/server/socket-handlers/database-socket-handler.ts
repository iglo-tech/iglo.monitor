import * as Effect from "effect/Effect";
import { KumaDatabase } from "@/server/services/kuma-database";
import { onRequest } from "@/server/socket-session";
import type { SessionRuntime } from "@/server/socket-session";

export function databaseSocketHandler(
    socket: Parameters<typeof onRequest>[1],
    runtime: SessionRuntime<KumaDatabase>
): void {
    onRequest(runtime, socket, { event: "getDatabaseSize", argumentCount: 0 }, () =>
        KumaDatabase.use((database) => database.size).pipe(Effect.map((size) => ({ size })))
    );
    onRequest(runtime, socket, { event: "shrinkDatabase", argumentCount: 0 }, () =>
        KumaDatabase.use((database) => database.shrink).pipe(Effect.as({}))
    );
}
