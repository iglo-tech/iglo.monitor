import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { UP } from "@/constants";
import { checkError } from "@/server/connection-error";
import { checkFailed } from "@/server/monitor-types/check";
import type { MonitorCheck } from "@/server/monitor-types/check";
import { attempt } from "@/server/monitor-types/connection";
import { radius } from "@/server/radius";

const DEFAULT_PORT = 1812;
/** The request ends at the time limit with a message of its own. Only the lookup of the name is ended this much later. */
const GRACE_MS = 1000;

/** Any value, because an imported database can hold anything. */
const RadiusSettings = Schema.Struct({
    hostname: Schema.Unknown,
    port: Schema.NullOr(Schema.Number),
    timeout: Schema.Number,
    radius_username: Schema.Unknown,
    radius_password: Schema.Unknown,
    radius_secret: Schema.Unknown,
    radius_called_station_id: Schema.Unknown,
    radius_calling_station_id: Schema.Unknown,
});
type RadiusSettings = typeof RadiusSettings.Type;

/** A request leaves out what is not text. */
const textOf = (value: unknown) => (typeof value === "string" ? value : undefined);

/** Asks a RADIUS server whether it accepts the user. */
export const radiusCheck: MonitorCheck<RadiusSettings> = {
    config: RadiusSettings,
    check: Effect.fnUntraced(function* (settings) {
        const startTime = yield* Clock.currentTimeMillis;
        const host = String(settings.hostname);
        // Monitors that were created before the update have no port.
        const port = settings.port ?? DEFAULT_PORT;
        const timeoutMs = settings.timeout * 1000;
        const { code } = yield* attempt((signal) =>
            radius(
                host,
                textOf(settings.radius_username),
                textOf(settings.radius_password),
                textOf(settings.radius_called_station_id),
                textOf(settings.radius_calling_station_id),
                // Without a secret, nothing is sent. An empty one is.
                settings.radius_secret === null || settings.radius_secret === undefined
                    ? undefined
                    : String(settings.radius_secret),
                port,
                // Two tries share the time.
                timeoutMs / 2,
                signal
            )
        ).pipe(
            Effect.timeoutOrElse({
                duration: timeoutMs + GRACE_MS,
                orElse: () =>
                    Effect.fail(
                        checkFailed(
                            checkError`RADIUS authentication failed for ${host}:${port}: no answer within the time limit`
                        )
                    ),
            })
        );
        const ping = (yield* Clock.currentTimeMillis) - startTime;
        return { status: UP, msg: code, ping };
    }),
};
