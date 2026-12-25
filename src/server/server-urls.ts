import { networkInterfaces } from "node:os";
import type { NetworkInterfaceInfo } from "node:os";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { errorMessage } from "@/server/services/error-message";

class ServerUrlsError extends Schema.TaggedError<ServerUrlsError>()("ServerUrlsError", {
    message: Schema.String,
}) {}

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

function lines(listening: Listening) {
    // Scripts wait for this line, see #302.
    if (listening.hostname) {
        return [`Listening on:  ${urlOf(listening, listening.hostname)}`];
    }
    const addresses = Object.values(networkInterfaces()).flatMap((list) => list ?? []);
    const hosts = ["localhost", ...externalHosts(addresses)];
    return ["Listening on:", ...hosts.map((host) => `-  ${urlOf(listening, host)}`)];
}

/** Logs where the server can be reached. */
export const logServerUrls = (listening: Listening) =>
    Effect.try({
        try: () => lines(listening),
        catch: (cause) => new ServerUrlsError({ message: errorMessage(cause) }),
    }).pipe(
        Effect.flatMap((texts) => Effect.forEach(texts, (text) => Effect.logInfo(text), { discard: true })),
        Effect.catchTag("ServerUrlsError", ({ message }) => Effect.logError(`Error printing server URLs: ${message}`))
    );
