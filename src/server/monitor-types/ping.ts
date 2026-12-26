import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { UP } from "@/constants";
import type { MonitorCheck } from "@/server/monitor-types/check";
import { ping } from "@/server/ping";

/** The numbers are in range: a monitor is read that way for its checks. */
const PingSettings = Schema.Struct({
    hostname: Schema.Unknown,
    ping_count: Schema.Number,
    ping_numeric: Schema.Boolean,
    ping_per_request_timeout: Schema.Number,
    packet_size: Schema.Number,
    timeout: Schema.Number,
});

export const pingCheck: MonitorCheck<typeof PingSettings.Type> = {
    config: PingSettings,
    check: (settings) =>
        ping(String(settings.hostname), {
            count: settings.ping_count,
            numeric: settings.ping_numeric,
            size: settings.packet_size,
            deadline: settings.timeout,
            timeout: settings.ping_per_request_timeout,
        }).pipe(Effect.map((time) => ({ status: UP, msg: "", ping: time }))),
};
