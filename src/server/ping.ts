import * as Effect from "effect/Effect";
import { domainToASCII } from "node:url";
import {
    PING_PACKET_SIZE_DEFAULT,
    PING_GLOBAL_TIMEOUT_DEFAULT,
    PING_COUNT_DEFAULT,
    PING_PER_REQUEST_TIMEOUT_DEFAULT,
} from "@/constants";
import { runCommand } from "@/server/command";
import { CheckError, checkError } from "@/server/connection-error";
import { convertToUTF8 } from "@/server/encoding";
import { checkFailed } from "@/server/monitor-types/check";
import type { CheckFailed } from "@/server/monitor-types/check";
import { logModule } from "@/server/services/logging";

export interface PingOptions {
    /** How many packets are sent. */
    readonly count?: number;
    /** Addresses instead of names in the output. */
    readonly numeric?: boolean;
    /** Bytes of each request. */
    readonly size?: number;
    /** Seconds until ping stops, however many packets it has sent. */
    readonly deadline?: number;
    /** Seconds to wait for each answer. */
    readonly timeout?: number;
}

/** The host of what may be written as an address with a port, a path or brackets. */
function hostOfDestination(destination: string) {
    const host = URL.parse(`http://${destination}`)?.hostname ?? destination;
    return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function buildPingArgs(destination: string, ipv6: boolean, options: Required<PingOptions>) {
    const { count, numeric, size, deadline, timeout } = options;
    if (process.platform === "win32") {
        const args = [ipv6 ? "-6" : "-4", "-n", String(count), "-w", String(timeout * 1000), "-l", String(size)];
        if (numeric) {
            args.push("-a");
        }
        return [...args, destination];
    }

    const isBsd = ["darwin", "freebsd", "openbsd"].includes(process.platform);
    return [
        ...(ipv6 && !isBsd ? ["-6"] : []),
        ...(numeric ? ["-n"] : []),
        "-c",
        String(count),
        "-s",
        String(size),
        ...(isBsd ? ["-W", String(timeout * 1000)] : ["-W", String(timeout), "-w", String(deadline)]),
        destination,
    ];
}

function parsePingTime(output: string) {
    const found =
        /(?:min\/avg\/max|round-trip).*?=\s*[\d.]+\/([\d.]+)/.exec(output) ?? /time[=<]\s*([\d.]+)\s*ms/i.exec(output);
    return found ? Math.round(Number(found[1])) : null;
}

/** Pings once over one protocol. Returns the time in milliseconds. */
export const pingAsync = Effect.fnUntraced(function* (
    destination: string,
    ipv6: boolean,
    {
        count = PING_COUNT_DEFAULT,
        numeric = true,
        size = PING_PACKET_SIZE_DEFAULT,
        deadline = PING_GLOBAL_TIMEOUT_DEFAULT,
        timeout = PING_PER_REQUEST_TIMEOUT_DEFAULT,
    }: PingOptions = {}
) {
    let host = hostOfDestination(destination);
    if (!ipv6 && !host.includes(":")) {
        host = domainToASCII(host);
    }
    const args = buildPingArgs(host, ipv6, { count, numeric, size, deadline, timeout });
    const result = yield* runCommand("ping", args, Math.max(deadline, timeout) * 1000).pipe(
        Effect.mapError(({ cause }) => checkFailed(cause))
    );
    const output = result.stderr || result.stdout;

    if (result.code !== 0) {
        // Only Windows needs its own encoding.
        const message = process.platform === "win32" ? convertToUTF8(output) : output;
        return yield* checkFailed(
            message ? new Error(message) : checkError`ping ${host} failed with exit code ${result.code}`
        );
    }

    const time = parsePingTime(result.stdout);
    if (time === null) {
        return yield* checkFailed(output ? new Error(output) : new CheckError("Unable to parse ping response"));
    }
    return time;
});

/** Pings a machine, over IPv6 if the first try fails without saying why. Returns the time in milliseconds. */
export const ping = (destination: string, options?: PingOptions) =>
    pingAsync(destination, false, options).pipe(
        Effect.catchIf(
            (error: CheckFailed) => !error.message,
            () => pingAsync(destination, true, options),
            (error) =>
                Effect.logDebug(`IPv6 error message: ${error.message}`).pipe(
                    Effect.annotateLogs(logModule("ping")),
                    Effect.andThen(Effect.fail(error))
                )
        )
    );
