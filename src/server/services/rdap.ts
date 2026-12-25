import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { errorMessage } from "@/server/services/error-message";
import { logModule } from "@/server/services/logging";
import { SettingsStore } from "@/server/services/settings-store";

const SERVERS_URL = "https://data.iana.org/rdap/dns.json";
const SERVERS_SETTING = "rdapDnsData";
const DAY_MS = 24 * 60 * 60 * 1000;
const REQUEST_TIMEOUT = "5 minutes";

class RdapFailed extends Schema.TaggedError<RdapFailed>()("RdapFailed", {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
}) {}

const ServerList = Schema.Struct({ services: Schema.Array(Schema.Unknown) });
/** Top-level domains, and the addresses of the servers that know their domains. */
const ServerEntry = Schema.Tuple([Schema.Array(Schema.String), Schema.Array(Schema.String)]);
const decodeEntry = Schema.decodeUnknownOption(ServerEntry);

const Answer = Schema.Struct({ events: Schema.Array(Schema.Unknown) });
const Expiration = Schema.Struct({ eventAction: Schema.Literal("expiration"), eventDate: Schema.String });
const decodeExpiration = Schema.decodeUnknownOption(Expiration);

type Servers = ReadonlyMap<string, string>;

/** The first server of each top-level domain. */
const readServers = (data: unknown) =>
    Effect.map(Schema.decodeUnknownEffect(ServerList)(data), ({ services }): Servers => {
        const servers = new Map<string, string>();
        for (const service of services) {
            const [names, [url]] = Option.getOrElse(decodeEntry(service), (): typeof ServerEntry.Type => [[], []]);
            for (const name of names) {
                if (url !== undefined && !servers.has(name)) {
                    servers.set(name, url);
                }
            }
        }
        return servers;
    });

const failed = (cause: unknown) => new RdapFailed({ message: errorMessage(cause), cause });

/** The body is null unless the status says that this is the answer. */
const request = (url: string) =>
    Effect.tryPromise({
        try: async (signal) => {
            const response = await fetch(url, { signal });
            const { status } = response;
            const body: unknown = status === 200 ? await response.json() : null;
            return { status, body };
        },
        catch: failed,
    }).pipe(
        Effect.timeoutOrElse({
            duration: REQUEST_TIMEOUT,
            orElse: () => Effect.fail(new RdapFailed({ message: "The server did not answer in time" })),
        })
    );

/** The registration data of domains. IANA lists the server for each top-level domain. */
export class Rdap extends Context.Service<
    Rdap,
    {
        /** The address of the server for a top-level domain, or null if there is none. */
        serverOf(topLevelDomain: string): Effect.Effect<string | null>;
        /** When a domain expires, in milliseconds. Null if the server does not say it. */
        expiryOf(server: string, domain: string): Effect.Effect<number | null>;
    }
>()("iglo.monitor/services/Rdap") {
    static readonly layer = Layer.effect(
        Rdap,
        Effect.gen(function* () {
            const settings = yield* SettingsStore;
            let current: { readonly servers: Servers; readonly until: number } | undefined;
            let isUpdating = false;

            // It takes some memory, and most servers never need it.
            const shippedServers = Effect.promise(
                () => import("@/server/assets/rdap-dns.json", { with: { type: "json" } })
            ).pipe(
                Effect.flatMap(({ default: data }) => readServers(data)),
                Effect.orDie
            );
            const offlineServers = settings.read(SERVERS_SETTING).pipe(
                Effect.flatMap(readServers),
                Effect.catch(() => shippedServers)
            );

            const download = Effect.gen(function* () {
                yield* Effect.logInfo("Updating RDAP DNS data from IANA...");
                const { status, body } = yield* request(SERVERS_URL);
                if (status !== 200) {
                    return yield* new RdapFailed({ message: `HTTP error: ${status}` });
                }
                const servers = yield* Effect.mapError(
                    readServers(body),
                    () => new RdapFailed({ message: "Invalid RDAP DNS data structure" })
                );
                yield* settings.set(SERVERS_SETTING, body, null);
                yield* Effect.logInfo("RDAP DNS data updated successfully.");
                return { servers, days: 7 };
            });

            const update = download.pipe(
                Effect.catch(({ message }) =>
                    Effect.logInfo(`Unable to update RDAP DNS data from source: ${message}`).pipe(
                        Effect.andThen(offlineServers),
                        Effect.map((servers) => ({ servers, days: 1 }))
                    )
                ),
                Effect.flatMap(({ servers, days }) =>
                    Effect.map(Clock.currentTimeMillis, (now) => {
                        current = { servers, until: now + days * DAY_MS };
                        return servers;
                    })
                )
            );

            const findServers = Effect.gen(function* () {
                const now = yield* Clock.currentTimeMillis;
                if (current && now < current.until) {
                    return current.servers;
                }
                if (isUpdating) {
                    return yield* offlineServers;
                }
                isUpdating = true;
                return yield* Effect.ensuring(
                    update,
                    Effect.sync(() => {
                        isUpdating = false;
                    })
                );
            });

            return Rdap.of({
                serverOf: Effect.fnUntraced(
                    function* (topLevelDomain: string) {
                        const server = (yield* findServers).get(topLevelDomain);
                        if (server === undefined) {
                            yield* Effect.logDebug(`No RDAP server found for TLD ${topLevelDomain}`);
                        }
                        return server ?? null;
                    },
                    Effect.annotateLogs(logModule("rdap"))
                ),
                expiryOf: Effect.fn("Rdap.expiryOf")(
                    function* (server: string, domain: string) {
                        const { status, body } = yield* request(`${server}domain/${domain}`);
                        if (status !== 200) {
                            return null;
                        }
                        const { events } = yield* Schema.decodeUnknownEffect(Answer)(body).pipe(
                            Effect.orElseSucceed(() => ({ events: [] }))
                        );
                        const [expiration] = events.flatMap((event) => Option.toArray(decodeExpiration(event)));
                        const expiry = Date.parse(expiration?.eventDate ?? "");
                        return Number.isNaN(expiry) ? null : expiry;
                    },
                    Effect.catchTag("RdapFailed", () =>
                        Effect.as(Effect.logWarning("Not able to get expiry date from RDAP"), null)
                    ),
                    Effect.annotateLogs(logModule("rdap"))
                ),
            });
        })
    );
}
