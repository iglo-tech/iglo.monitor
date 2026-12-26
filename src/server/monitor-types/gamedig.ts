import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { GameDig } from "gamedig";
import { UP } from "@/constants";
import { checkFailed } from "@/server/monitor-types/check";
import type { MonitorCheck } from "@/server/monitor-types/check";
import { attempt } from "@/server/monitor-types/connection";

const GameDigSettings = Schema.Struct({
    game: Schema.Unknown,
    hostname: Schema.Unknown,
    port: Schema.Unknown,
    gamedig_given_port_only: Schema.Boolean,
    gamedig_token: Schema.Unknown,
    timeout: Schema.Number,
});

export const gameDigCheck: MonitorCheck<typeof GameDigSettings.Type> = {
    config: GameDigSettings,
    // The driver cannot be stopped. A stop does not wait for it, and each of its attempts ends at the timeout.
    check: Effect.fnUntraced(function* (settings) {
        const timeoutMs = settings.timeout * 1000;
        const { name, ping } = yield* attempt(() =>
            GameDig.query({
                type: settings.game,
                host: settings.hostname,
                port: settings.port,
                givenPortOnly: settings.gamedig_given_port_only,
                socketTimeout: timeoutMs,
                attemptTimeout: timeoutMs,
                ...(settings.gamedig_token ? { token: settings.gamedig_token } : {}),
            })
        ).pipe(
            // The stack of the driver lists every attempt.
            Effect.mapError(({ message }) => checkFailed(new Error(message)))
        );
        return { status: UP, msg: name, ping };
    }),
};
