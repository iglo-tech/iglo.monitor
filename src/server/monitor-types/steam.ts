import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import dns from "node:dns/promises";
import net from "node:net";
import { PING_COUNT_DEFAULT, PING_PER_REQUEST_TIMEOUT_DEFAULT, UP } from "@/constants";
import { CheckError, checkError } from "@/server/connection-error";
import httpClient from "@/server/http-client";
import { checkStatusCode } from "@/server/http-utils";
import { checkFailed } from "@/server/monitor-types/check";
import type { CheckFailed, MonitorCheck } from "@/server/monitor-types/check";
import { attempt } from "@/server/monitor-types/connection";
import { ping } from "@/server/ping";
import type { Settings } from "@/server/settings";

const API_URL = "https://api.steampowered.com/IGameServersService/GetServerList/v1/";

const SteamSettings = Schema.Struct({
    hostname: Schema.Unknown,
    port: Schema.Unknown,
    ignore_tls: Schema.Boolean,
    maxredirects: Schema.Number,
    accepted_statuscodes_json: Schema.Unknown,
    packet_size: Schema.Unknown,
    timeout: Schema.Number,
});
type SteamSettings = typeof SteamSettings.Type;

const Found = Schema.Struct({
    response: Schema.Struct({
        servers: Schema.NonEmptyArray(Schema.Struct({ name: Schema.optionalKey(Schema.Unknown) })),
    }),
});

/** The milliseconds that are left, or a failure. */
const remainingUntil = (deadline: number) =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
        now < deadline
            ? Effect.succeed(deadline - now)
            : Effect.fail(checkFailed(new CheckError("Steam monitor timed out")))
    );

/** The API finds a server by its address only. */
const addressOf = Effect.fnUntraced(function* (hostname: unknown) {
    const name = String(hostname ?? "");
    if (net.isIP(name) !== 0) {
        return name;
    }
    return yield* attempt(() => dns.lookup(name, { all: true })).pipe(
        Effect.flatMap((addresses) => {
            const { address } = addresses.find(({ family }) => family === 4) ?? addresses[0] ?? {};
            return address === undefined
                ? Effect.fail(checkFailed(new CheckError("DNS lookup returned no addresses")))
                : Effect.succeed(address);
        }),
        Effect.mapError(({ cause }) =>
            checkFailed(checkError`Unable to resolve Steam server hostname "${hostname}": ${cause}`)
        )
    );
});

/** Asks the Steam API for a game server, and pings the server if it is listed. */
export const makeSteamCheck = (settings: Pick<Settings, "get">): MonitorCheck<SteamSettings> => ({
    config: SteamSettings,
    check: Effect.fnUntraced(function* (monitor) {
        const deadline = (yield* Clock.currentTimeMillis) + monitor.timeout * 1000;
        const key = yield* attempt(() => settings.get("steamAPIKey"));
        if (!key) {
            return yield* checkFailed(new CheckError("Steam API Key not found"));
        }
        const address = yield* addressOf(monitor.hostname).pipe(
            Effect.timeoutOrElse({
                duration: yield* remainingUntil(deadline),
                orElse: () => Effect.fail(checkFailed(new CheckError("Steam hostname lookup timed out"))),
            })
        );

        const timeout = yield* remainingUntil(deadline);
        const { data } = yield* attempt((interruption) =>
            httpClient.get(API_URL, {
                timeout,
                interruption,
                headers: { Accept: "*/*" },
                tls: { rejectUnauthorized: !monitor.ignore_tls },
                maxRedirects: monitor.maxredirects,
                validateStatus: (status) =>
                    checkStatusCode(status, JSON.parse(String(monitor.accepted_statuscodes_json))),
                params: { filter: `addr\\${address}:${String(monitor.port)}`, key },
            })
        );
        if (!Schema.is(Found)(data)) {
            return yield* checkFailed(new CheckError("Server not found on Steam"));
        }
        const [{ name }] = data.response.servers;
        const found = { status: UP, msg: name === undefined || name === null ? null : String(name) };

        // A server can be up and not answer a ping. Then the beat has the time of the whole check.
        return yield* remainingUntil(deadline).pipe(
            Effect.map((remaining) => remaining / 1000),
            Effect.flatMap((seconds) =>
                ping(String(monitor.hostname), {
                    count: PING_COUNT_DEFAULT,
                    size: Number(monitor.packet_size),
                    deadline: seconds,
                    timeout: Math.min(seconds, PING_PER_REQUEST_TIMEOUT_DEFAULT),
                })
            ),
            Effect.match({ onFailure: (_: CheckFailed) => found, onSuccess: (time) => ({ ...found, ping: time }) })
        );
    }),
});
