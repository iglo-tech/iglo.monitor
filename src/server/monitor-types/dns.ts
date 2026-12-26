import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { Resolver } from "node:dns/promises";
import net from "node:net";
import { UP } from "@/constants";
import { CheckError, checkError } from "@/server/connection-error";
import { evaluateConditions } from "@/server/monitor-conditions/evaluator";
import { ConditionExpressionGroup } from "@/server/monitor-conditions/expression";
import { CheckFailed, checkFailed } from "@/server/monitor-types/check";
import type { MonitorCheck } from "@/server/monitor-types/check";
import { attempt } from "@/server/monitor-types/connection";
import { logModule } from "@/server/services/logging";
import { Sqlite } from "@/server/services/sqlite";

/** Any value, because an imported database can hold anything. */
const DnsSettings = Schema.Struct({
    id: Schema.Number,
    hostname: Schema.Unknown,
    port: Schema.Unknown,
    dns_resolve_server: Schema.Unknown,
    dns_resolve_type: Schema.Unknown,
    dns_last_result: Schema.Unknown,
    conditions: Schema.Unknown,
    timeout: Schema.NullOr(Schema.Number),
});
type DnsSettings = typeof DnsSettings.Type;

/** What a name server answered: the text for the owner, and the values that a condition can compare. */
interface Answer {
    readonly message: string;
    /** A record that has no value to compare, such as a CAA record without "issue", is `undefined`. */
    readonly records: ReadonlyArray<string | undefined>;
}

const listed = (label: string, records: ReadonlyArray<string>) => ({
    message: `${label}: ${records.join(" | ")}`,
    records,
});

/** One call of a resolver, and the answer that is made of what it finds. */
const query =
    <A>(ask: (resolver: Resolver, name: string) => PromiseLike<A>, answer: (found: A) => Answer) =>
    (resolver: Resolver, name: string) =>
        Effect.map(
            attempt(() => ask(resolver, name)),
            answer
        );

const QUERIES = new Map([
    [
        "A",
        query(
            (resolver, name) => resolver.resolve4(name),
            (found) => listed("Records", found)
        ),
    ],
    [
        "AAAA",
        query(
            (resolver, name) => resolver.resolve6(name),
            (found) => listed("Records", found)
        ),
    ],
    [
        "PTR",
        query(
            (resolver, name) => resolver.reverse(name),
            (found) => listed("Records", found)
        ),
    ],
    [
        "TXT",
        query(
            (resolver, name) => resolver.resolveTxt(name),
            (found) => ({ message: `Records: ${found.join(" | ")}`, records: found.flat() })
        ),
    ],
    [
        "CNAME",
        query(
            (resolver, name) => resolver.resolveCname(name),
            ([first]) => ({ message: first, records: [first] })
        ),
    ],
    [
        "CAA",
        query(
            (resolver, name) => resolver.resolveCaa(name),
            (found) => ({
                message: `Records: ${found
                    .map((record) => record.issue)
                    .filter(Boolean)
                    .join(" | ")}`,
                records: found.map((record) => record.issue),
            })
        ),
    ],
    [
        "MX",
        query(
            (resolver, name) => resolver.resolveMx(name),
            (found) => ({
                message: found
                    .map((record) => `Hostname: ${record.exchange} - Priority: ${record.priority}`)
                    .join(" | "),
                records: found.map((record) => record.exchange),
            })
        ),
    ],
    [
        "NS",
        query(
            (resolver, name) => resolver.resolveNs(name),
            (found) => listed("Servers", found)
        ),
    ],
    [
        "SOA",
        query(
            (resolver, name) => resolver.resolveSoa(name),
            (record) => ({
                message: `NS-Name: ${record.nsname} | Hostmaster: ${record.hostmaster} | Serial: ${record.serial} | Refresh: ${record.refresh} | Retry: ${record.retry} | Expire: ${record.expire} | MinTTL: ${record.minttl}`,
                records: [record.nsname],
            })
        ),
    ],
    [
        "SRV",
        query(
            (resolver, name) => resolver.resolveSrv(name),
            (found) => ({
                message: found
                    .map(
                        (record) =>
                            `Name: ${record.name} | Port: ${record.port} | Priority: ${record.priority} | Weight: ${record.weight}`
                    )
                    .join(" | "),
                records: found.map((record) => record.name),
            })
        ),
    ],
]);

/** A resolver whose queries end at the limit, and with an interruption. */
const withResolver = <A>(timeoutMs: number, ask: (resolver: Resolver) => Effect.Effect<A, CheckFailed>) =>
    Effect.acquireUseRelease(
        Effect.sync(() => {
            const resolver = new Resolver();
            return { resolver, timer: setTimeout(() => resolver.cancel(), timeoutMs) };
        }),
        ({ resolver }) => ask(resolver),
        ({ resolver, timer }) =>
            Effect.sync(() => {
                clearTimeout(timer);
                resolver.cancel();
            })
    );

/** The addresses that a name has, of both families. A name that has none gives an empty list. */
const addressesOf = (resolver: Resolver, name: string) =>
    Effect.map(
        Effect.all(
            [
                Effect.result(attempt(() => resolver.resolve4(name))),
                Effect.result(attempt(() => resolver.resolve6(name))),
            ],
            { concurrency: "unbounded" }
        ),
        (lookups) => lookups.flatMap((lookup) => (Result.isSuccess(lookup) ? lookup.success : []))
    );

/**
 * The addresses of a list of name servers with commas. A name, such as that of a container, is looked up, and one
 * that cannot be is left out.
 */
const serverAddresses = Effect.fnUntraced(function* (list: unknown, timeoutMs: number) {
    const entries = String(list ?? "")
        .replaceAll(/\s/g, "")
        .split(",")
        .filter((entry) => entry !== "");
    if (entries.length === 0) {
        return yield* checkFailed(
            new CheckError(
                "No Resolver Servers specified. Please specify at least one resolver server like 1.1.1.1 or a hostname"
            )
        );
    }
    const found = yield* withResolver(timeoutMs, (resolver) =>
        Effect.forEach(
            entries,
            (entry) =>
                Effect.map(net.isIP(entry) ? Effect.succeed([entry]) : addressesOf(resolver, entry), (addresses) => ({
                    entry,
                    addresses,
                })),
            { concurrency: "unbounded" }
        )
    );
    for (const { entry, addresses } of found) {
        if (addresses.length === 0) {
            yield* Effect.logError(`Invalid resolver server ${entry}`).pipe(Effect.annotateLogs(logModule("DNS")));
        }
    }
    const addresses = found.flatMap((server) => server.addresses);
    if (addresses.length === 0) {
        return yield* checkFailed(
            new CheckError(
                "None of the configured resolver servers could be resolved to an IP address. Please provide a comma-separated list of valid resolver hostnames or IP addresses."
            )
        );
    }
    return addresses;
});

/** Whether the records meet the conditions of the monitor. Without conditions, any record does. */
const meetsConditions = (conditions: unknown, records: Answer["records"]) =>
    Result.gen(function* () {
        const group = yield* Result.try({
            try: () => ConditionExpressionGroup.fromMonitor({ conditions }),
            catch: (cause) => cause,
        });
        if (group === null) {
            return records.length > 0;
        }
        for (const record of records) {
            if (record !== undefined && (yield* evaluateConditions(group, { record }))) {
                return true;
            }
        }
        return false;
    });

/** Looks up a record of a name at the name servers of the monitor. */
export const makeDnsCheck = Effect.gen(function* () {
    const sqlite = yield* Sqlite;

    const check: MonitorCheck<DnsSettings>["check"] = Effect.fnUntraced(function* (settings) {
        const startTime = yield* Clock.currentTimeMillis;
        // Half of the time for the name servers, and half for the question.
        const timeoutMs = ((settings.timeout ?? 20) * 1000) / 2;
        const servers = yield* serverAddresses(settings.dns_resolve_server, timeoutMs);
        const type = settings.dns_resolve_type;
        const ask = QUERIES.get(String(type));
        if (ask === undefined) {
            return yield* checkFailed(checkError`Unknown record type: ${type}`);
        }
        const { message, records } = yield* withResolver(timeoutMs, (resolver) =>
            Effect.flatMap(
                Effect.try({
                    try: () => resolver.setServers(servers.map((server) => `[${server}]:${String(settings.port)}`)),
                    catch: checkFailed,
                }),
                () => ask(resolver, String(settings.hostname))
            )
        );
        const ping = (yield* Clock.currentTimeMillis) - startTime;

        const failed = (cause: unknown) =>
            new CheckFailed({ message: checkFailed(cause).message, cause, findings: { ping } });
        const isMet = yield* Effect.fromResult(meetsConditions(settings.conditions, records)).pipe(
            Effect.mapError(failed)
        );
        // Only once the conditions could be asked, whatever they said.
        if (settings.dns_last_result !== message && message !== undefined) {
            yield* sqlite
                .exec("UPDATE `monitor` SET dns_last_result = ? WHERE id = ?", [message, settings.id])
                .pipe(Effect.mapError(failed));
        }
        if (!isMet) {
            return yield* failed(new Error(message));
        }
        return { status: UP, msg: message, ping };
    });

    return { config: DnsSettings, check } satisfies MonitorCheck<DnsSettings>;
});
