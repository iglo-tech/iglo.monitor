import { networkInterfaces } from "node:os";
import type { NetworkInterfaceInfo } from "node:os";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { errorMessage } from "@/server/services/error-message";

class ServerUrlsError extends Schema.TaggedError<ServerUrlsError>()("ServerUrlsError", {
    message: Schema.String,
}) {}

const attempt = <A>(evaluate: () => A) =>
    Effect.try({ try: evaluate, catch: (cause) => new ServerUrlsError({ message: errorMessage(cause) }) });

interface Listening {
    readonly port: number;
    /** Without one the server listens on every address of the host. */
    readonly hostname: string | undefined;
    readonly isHTTPS: boolean;
}

/** The other addresses of the host, those of IPv4 first. */
export const externalHosts = (
    addresses: ReadonlyArray<Pick<NetworkInterfaceInfo, "address" | "family" | "internal">>
) =>
    addresses
        .filter(({ internal }) => !internal)
        .sort((a, b) => a.family.localeCompare(b.family) || a.address.localeCompare(b.address))
        .map(({ address, family }) => (family === "IPv6" ? `[${address}]` : address));

function urlOf({ port, isHTTPS }: Listening, host: string) {
    const url = new URL(`${isHTTPS ? "https" : "http"}://${host}`);
    url.port = String(port);
    return url.origin;
}

const logUrl = (prefix: string, listening: Listening, host: string) =>
    Effect.flatMap(
        attempt(() => urlOf(listening, host)),
        (url) => Effect.logInfo(`${prefix}  ${url}`)
    );

/** Logs where the server can be reached. */
export const logServerUrls = (listening: Listening) =>
    Effect.gen(function* () {
        // Scripts wait for the first line, see #302, so it does not depend on what follows.
        if (listening.hostname) {
            return yield* logUrl("Listening on:", listening, listening.hostname);
        }
        yield* Effect.logInfo("Listening on:");
        yield* logUrl("-", listening, "localhost");
        const addresses = yield* attempt(() => Object.values(networkInterfaces()).flatMap((list) => list ?? []));
        yield* Effect.forEach(externalHosts(addresses), (host) => logUrl("-", listening, host), { discard: true });
    }).pipe(
        Effect.catchTag("ServerUrlsError", ({ message }) => Effect.logError(`Error printing server URLs: ${message}`))
    );
