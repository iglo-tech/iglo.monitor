import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { createClient } from "redis";
import { UP } from "@/constants";
import type { MonitorCheck } from "@/server/monitor-types/check";
import { attempt, failed, withConnection } from "@/server/monitor-types/connection";

const RedisSettings = Schema.Struct({
    /** Without an address, the driver asks the local server. */
    database_connection_string: Schema.NullOr(Schema.String),
    ignore_tls: Schema.Boolean,
    timeout: Schema.Number,
});

const open = ({ database_connection_string, ignore_tls, timeout }: typeof RedisSettings.Type) =>
    Effect.try({
        try: () => {
            const timeoutMs = timeout * 1000;
            const stop = new AbortController();
            const client = createClient({
                ...(database_connection_string !== null && { url: database_connection_string }),
                socket: {
                    rejectUnauthorized: !ignore_tls,
                    connectTimeout: timeoutMs,
                    socketTimeout: timeoutMs,
                    reconnectStrategy: false,
                    signal: stop.signal,
                },
                commandOptions: { abortSignal: AbortSignal.timeout(timeoutMs) },
            });
            // The driver also reports an error here that a call has already failed with.
            client.on("error", () => {});
            return { client, stop };
        },
        catch: failed,
    });

export const redisCheck: MonitorCheck<typeof RedisSettings.Type> = {
    config: RedisSettings,
    check: Effect.fnUntraced(function* (settings) {
        const msg = yield* withConnection(
            {
                name: "Redis",
                open: open(settings),
                cut: ({ client, stop }) => {
                    if (client.isOpen) {
                        client.destroy();
                    }
                    // `destroy` does not know a socket that is still connecting.
                    stop.abort();
                },
            },
            settings.timeout * 1000,
            ({ client }) =>
                Effect.andThen(
                    attempt(() => client.connect()),
                    attempt(() => client.ping())
                )
        );
        return { status: UP, msg: String(msg) };
    }),
};
