import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import snmp from "net-snmp";
import type { Varbind } from "net-snmp";
import { MAX_INTERVAL_SECOND, MAX_MONITOR_RETRIES, MIN_PROVIDER_TIMEOUT_SECOND, UP } from "@/constants";
import { checkedText, CheckError, checkError } from "@/server/connection-error";
import { evaluateJsonQuery } from "@/server/json-query";
import { checkFailed } from "@/server/monitor-types/check";
import type { MonitorCheck } from "@/server/monitor-types/check";
import { attempt, failed, withConnection } from "@/server/monitor-types/connection";
import { pending } from "@/server/monitor-types/pending";
import { logModule } from "@/server/services/logging";

/**
 * Any value, because an imported database can hold anything. The other columns stay, so that the message of an up
 * check hides what is private in them.
 */
const SnmpSettings = Schema.StructWithRest(
    Schema.Struct({
        hostname: Schema.Unknown,
        port: Schema.Unknown,
        timeout: Schema.Unknown,
        maxretries: Schema.Unknown,
        snmp_version: Schema.Unknown,
        snmp_v3_username: Schema.Unknown,
        radius_password: Schema.Unknown,
        snmp_oid: Schema.Unknown,
        json_path: Schema.Unknown,
        json_path_operator: Schema.Unknown,
        expected_value: Schema.Unknown,
    }),
    [Schema.Record(Schema.String, Schema.Unknown)]
);
type SnmpSettings = typeof SnmpSettings.Type;

/** How often a request is sent again, and how long all of the tries have together. */
function limitsOf({ maxretries, timeout }: SnmpSettings) {
    const retries = Number(maxretries);
    const seconds = Number(timeout);
    return {
        retries: Number.isSafeInteger(retries) && retries >= 0 && retries <= MAX_MONITOR_RETRIES ? retries : 0,
        timeoutMs:
            Number.isFinite(seconds) && seconds >= MIN_PROVIDER_TIMEOUT_SECOND && seconds <= MAX_INTERVAL_SECOND
                ? seconds * 1000
                : 20_000,
    };
}

/** Prepares the session. The library looks up the host name only when it sends. */
function openSession(settings: SnmpSettings) {
    const { retries, timeoutMs } = limitsOf(settings);
    const options = {
        port: settings.port || "161",
        retries,
        timeout: Math.max(1, timeoutMs / (retries + 1)),
        version: snmp.Version[String(settings.snmp_version)],
    };
    // SNMPv3 is used without authentication and privacy, which need settings that a monitor does not have.
    const session =
        settings.snmp_version === "3"
            ? snmp.createV3Session(
                  settings.hostname,
                  { name: settings.snmp_v3_username, level: snmp.SecurityLevel.noAuthNoPriv },
                  options
              )
            : snmp.createSession(
                  settings.hostname,
                  settings.radius_password === null || settings.radius_password === undefined
                      ? undefined
                      : String(settings.radius_password),
                  options
              );
    const { outcome, succeed, fail } = pending<ReadonlyArray<Varbind>>();
    session.on("error", (error) => {
        fail(checkError`Error creating SNMP session: ${error}`);
    });
    return { session, outcome, succeed, fail, timeoutMs };
}

/** Reads one value of an agent, and asks the JSON query about it. */
export const snmpCheck: MonitorCheck<SnmpSettings> = {
    config: SnmpSettings,
    check: Effect.fnUntraced(function* (settings) {
        if (settings.snmp_version === "3" && !settings.snmp_v3_username) {
            return yield* checkFailed(new CheckError("SNMPv3 username is required"));
        }
        const { timeoutMs } = limitsOf(settings);
        const oid = String(settings.snmp_oid);
        const varbinds = yield* withConnection(
            {
                name: "SNMP",
                open: Effect.try({ try: () => openSession(settings), catch: checkFailed }),
                // Closing also ends the requests that are waiting.
                cut: ({ session }) => session.close(),
            },
            timeoutMs,
            ({ session, outcome, succeed, fail }) =>
                Effect.try({
                    try: () =>
                        session.get([oid], (error, found) => {
                            if (error) {
                                fail(error);
                            } else {
                                succeed(found);
                            }
                        }),
                    catch: failed,
                }).pipe(
                    Effect.andThen(outcome),
                    Effect.timeoutOrElse({
                        duration: timeoutMs,
                        orElse: () =>
                            Effect.suspend(() => {
                                const error = checkError`SNMP request timed out after ${timeoutMs / 1000} seconds`;
                                session.cancelRequests(error);
                                return Effect.fail(failed(error));
                            }),
                    })
                )
        );

        const [first] = varbinds;
        if (first === undefined) {
            return yield* checkFailed(checkError`No varbinds returned from SNMP session (OID: ${oid})`);
        }
        yield* Effect.logDebug(
            `SNMP: Received varbinds (Type: ${snmp.ObjectType[first.type]} Length: ${String(first.value).length})`
        ).pipe(Effect.annotateLogs(logModule("snmp")));
        if (first.type === snmp.ObjectType.NoSuchInstance) {
            return yield* checkFailed(checkError`The SNMP query returned that no instance exists for OID ${oid}`);
        }
        const { expected_value: expectedValue } = settings;
        if (expectedValue === null || expectedValue === undefined) {
            return yield* checkFailed(new CheckError("The monitor has no expected value"));
        }
        const operator = String(settings.json_path_operator);
        // One OID per monitor, so the first value is the one that was asked for.
        const { status, response } = yield* attempt(() =>
            evaluateJsonQuery(
                first.value,
                settings.json_path ? String(settings.json_path) : "",
                operator,
                String(expectedValue)
            )
        );
        if (!status) {
            return yield* checkFailed(
                checkError`JSON query does not pass (comparing ${response} ${operator} ${expectedValue})`
            );
        }
        return {
            status: UP,
            msg: checkedText(settings)`JSON query passes (comparing ${response} ${operator} ${expectedValue})`,
        };
    }),
};
