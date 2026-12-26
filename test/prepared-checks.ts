import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import type { CheckFindings } from "@/server/monitor-record";
import { prepareCheck } from "@/server/monitor-types/check";
import type { MonitorCheck } from "@/server/monitor-types/check";

/** The settings by the names that the old types use, with any value. */
interface Settings {
    readonly databaseConnectionString?: unknown;
    readonly databaseQuery?: unknown;
    readonly jsonPath?: unknown;
    readonly expectedValue?: unknown;
    readonly ignoreTls?: unknown;
    readonly timeout?: unknown;
    readonly conditions?: unknown;
    readonly radiusPassword?: unknown;
    readonly basic_auth_user?: unknown;
    readonly basic_auth_pass?: unknown;
    readonly hostname?: unknown;
    readonly port?: unknown;
    readonly game?: unknown;
    readonly gamedigGivenPortOnly?: unknown;
    readonly gamedigToken?: unknown;
    readonly maxredirects?: unknown;
    readonly acceptedStatuscodes?: ReadonlyArray<unknown>;
    readonly packetSize?: unknown;
}

const columnsOf = (monitor: Settings) => ({
    database_connection_string: monitor.databaseConnectionString ?? null,
    database_query: monitor.databaseQuery ?? null,
    json_path: monitor.jsonPath ?? null,
    expected_value: monitor.expectedValue ?? null,
    ignore_tls: Boolean(monitor.ignoreTls),
    timeout: monitor.timeout ?? 20,
    conditions: monitor.conditions ?? null,
    radius_password: monitor.radiusPassword ?? null,
    basic_auth_user: monitor.basic_auth_user ?? null,
    basic_auth_pass: monitor.basic_auth_pass ?? null,
    hostname: monitor.hostname ?? null,
    port: monitor.port ?? null,
    game: monitor.game ?? null,
    gamedig_given_port_only: Boolean(monitor.gamedigGivenPortOnly),
    gamedig_token: monitor.gamedigToken ?? null,
    maxredirects: monitor.maxredirects ?? 10,
    accepted_statuscodes_json: JSON.stringify(monitor.acceptedStatuscodes ?? ["200-299"]),
    packet_size: monitor.packetSize ?? 56,
});

/** Runs a rewritten type as the old ones ran: it fills in the beat, and fails with the error of the driver. */
export const asClass = <Config>(type: MonitorCheck<Config>) => {
    const run = prepareCheck(type);
    return {
        check: async (
            monitor: Settings,
            beat: Partial<CheckFindings> = {},
            _server?: unknown,
            signal?: AbortSignal
        ) => {
            const outcome = await Effect.runPromise(Effect.result(run(columnsOf(monitor))), { signal });
            if (Result.isFailure(outcome)) {
                Object.assign(beat, outcome.failure.findings);
                throw outcome.failure.cause;
            }
            Object.assign(beat, outcome.success);
        },
    };
};
