import crypto, { X509Certificate } from "node:crypto";
import { isIP } from "node:net";
import type { Socket } from "node:net";
import tls from "node:tls";
import dayjs from "dayjs";
import dayjsUtc from "dayjs/plugin/utc";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { logSettings } from "@/server/logger";
import { errorMessage } from "@/server/services/error-message";
import { logModule } from "@/server/services/logging";

dayjs.extend(dayjsUtc);

// ssl-checker by @dyaa
// https://github.com/dyaa/ssl-checker/blob/master/src/index.ts

export type CertificateType = "self-signed" | "root CA" | "server" | "intermediate CA";

export interface PeerCertificateLink {
    readonly subject?: { readonly CN?: unknown };
    readonly issuer?: { readonly CN?: unknown };
    readonly valid_from?: string;
    readonly valid_to?: string;
    readonly fingerprint?: string;
    readonly fingerprint256?: string;
    readonly subjectaltname?: string;
    readonly issuerCertificate?: PeerCertificateLink | null;
}

export interface ParsedCertificate extends Omit<PeerCertificateLink, "issuerCertificate"> {
    validTo?: Date;
    validFor?: Array<string>;
    daysRemaining?: number;
    certType?: CertificateType;
    issuerCertificate?: ParsedCertificate | null;
}

export interface CertificateCheckResult {
    readonly valid: boolean;
    readonly certInfo: ParsedCertificate;
}

export interface CertificateSocket {
    readonly authorized?: boolean;
    getPeerCertificate(detailed: true): PeerCertificateLink;
}

/** Raised when a peer certificate chain exceeds the maximum depth of 500 links. */
export class CertificateChainError extends Schema.TaggedError<CertificateChainError>()("CertificateChainError", {
    message: Schema.String,
}) {}

const ISRG_CROSS_SIGNED_FINGERPRINTS = [
    // ISRG X1 cross-signed with DST X3
    "6D:99:FB:26:5E:B1:C5:B3:74:47:65:FC:BC:64:8F:3C:D8:E1:BF:FA:FD:C4:C2:F9:9B:9D:47:CF:7F:F1:C2:4F",
    // ISRG X2 cross-signed with ISRG X1
    "8B:05:B6:8C:C6:59:E5:ED:0F:CB:38:F2:C9:42:FB:FD:20:0E:6F:2F:F9:F8:5D:63:C6:99:4E:F5:E0:B0:27:01",
] as const;

const getDaysBetween = (validFrom: Date, validTo: Date) =>
    Math.round(Math.abs(validFrom.getTime() - validTo.getTime()) / 8.64e7);

/** Get days remaining from a time range. */
export const getDaysRemaining = (validFrom: Date | string | number, validTo: Date | string | number): number => {
    const from = new Date(validFrom);
    const to = new Date(validTo);
    const daysRemaining = getDaysBetween(from, to);
    if (to.getTime() < Date.now()) {
        return -daysRemaining;
    }
    return daysRemaining;
};

/**
 * Fix certificate info for display.
 * Fails with `CertificateChainError` if the certificate chain length exceeds 500.
 */
const parseCertificateInfo = Effect.fnUntraced(
    function* (info: PeerCertificateLink) {
        const now = dayjs.utc(yield* Clock.currentTimeMillis);
        const existingList = new Set<string>();
        const chain: Array<ParsedCertificate> = [];
        let link: PeerCertificateLink | null | undefined = info;

        for (let i = 0; link !== null && link !== undefined; i++) {
            yield* Effect.logDebug(`[${i}] ${String(link.fingerprint)}`);

            if (!link.valid_from || !link.valid_to) {
                const raw: ParsedCertificate = link;
                if (chain.length === 0) {
                    return raw;
                }
                const previous = chain.at(-1);
                if (previous) {
                    previous.issuerCertificate = raw;
                }
                break;
            }

            const validTo = new Date(link.valid_to);
            const validFor = link.subjectaltname?.replaceAll(/DNS:|IP Address:/g, "").split(", ");
            const daysRemaining = dayjs.utc(validTo).diff(now, "day");
            existingList.add(String(link.fingerprint));

            const next: PeerCertificateLink | null | undefined = link.issuerCertificate;
            const isEnd = next === null || next === undefined;
            const isLoop = !isEnd && existingList.has(String(next.fingerprint));
            if (isLoop) {
                // A root CA certificate is typically signed by itself, so issuerCertificate references itself.
                yield* Effect.logDebug(`[Last] ${String(next.fingerprint)}`);
            }
            const certType: CertificateType =
                isEnd || isLoop ? (i === 0 ? "self-signed" : "root CA") : i === 0 ? "server" : "intermediate CA";

            const parsed: ParsedCertificate = {
                ...link,
                validTo,
                validFor,
                daysRemaining,
                certType,
                issuerCertificate: null,
            };
            const previous = chain.at(-1);
            if (previous) {
                previous.issuerCertificate = parsed;
            }
            chain.push(parsed);

            if (isEnd || isLoop) {
                break;
            }

            // Should be no use, but just in case.
            if (i > 500) {
                return yield* new CertificateChainError({ message: "Dead loop occurred in parseCertificateInfo" });
            }
            link = next;
        }

        const fallback: ParsedCertificate = info;
        return chain[0] ?? fallback;
    },
    Effect.annotateLogs(logModule("cert"))
);

/** Formats an already-read peer certificate chain. */
export const parsePeerCertificate: (
    info: PeerCertificateLink,
    authorized: boolean
) => Effect.Effect<CertificateCheckResult, CertificateChainError> = Effect.fnUntraced(function* (
    info: PeerCertificateLink,
    authorized: boolean
) {
    const startTime = yield* Clock.currentTimeMillis;

    yield* Effect.logDebug("Parsing Certificate Info").pipe(Effect.annotateLogs(logModule("cert")));
    const certInfo = yield* parseCertificateInfo(info);

    if (logSettings.printTimings) {
        const elapsed = (yield* Clock.currentTimeMillis) - startTime;
        yield* Effect.logDebug(`Cert Info Query Time: ${elapsed}ms`).pipe(Effect.annotateLogs(logModule("monitor")));
    }

    return {
        valid: authorized,
        certInfo,
    };
});

/** Check if a TLS socket's peer certificate is valid and parse its chain. */
export const checkCertificate: (
    socket: CertificateSocket | null | undefined
) => Effect.Effect<CertificateCheckResult | null, CertificateChainError> = Effect.fnUntraced(function* (
    socket: CertificateSocket | null | undefined
) {
    if (socket === undefined || socket === null) {
        return null;
    }

    const info = socket.getPeerCertificate(true);
    const valid = Boolean(socket.authorized);
    return yield* parsePeerCertificate(info, valid);
});

class ConnectFailed extends Schema.TaggedError<ConnectFailed>()("ConnectFailed", {
    phase: Schema.Literals(["connect", "socket", "closed"]),
    message: Schema.String,
}) {}

const openTlsSocket = (hostname: string, port: number, tunnel?: Socket) =>
    Effect.try({
        try: () => {
            const address = hostname.replaceAll(/^\[|\]$/g, "");
            // oxlint-disable-next-line typescript/no-unsafe-assignment -- tsgolint reads `tls.connect` as an error type, tsc does not.
            const socket: tls.TLSSocket = tls.connect({
                ...(tunnel ? { socket: tunnel } : { port }),
                host: address,
                // An address must not be sent as the server name. The certificate is then checked for the host.
                servername: isIP(address) ? "" : hostname,
                rejectUnauthorized: false,
            });
            // Prevent unhandled error events if the socket fails before or after handshake listeners run.
            socket.on("error", () => {});
            return socket;
        },
        catch: (cause) => {
            tunnel?.destroy();
            return new ConnectFailed({ phase: "connect", message: errorMessage(cause) });
        },
    });

const awaitHandshake = (socket: tls.TLSSocket) =>
    Effect.callback<tls.TLSSocket, ConnectFailed>((resume) => {
        socket.once("secureConnect", () => resume(Effect.succeed(socket)));
        socket.on("error", (error: Error) => {
            resume(Effect.fail(new ConnectFailed({ phase: "socket", message: error.message })));
        });
        socket.once("close", () => {
            resume(Effect.fail(new ConnectFailed({ phase: "closed", message: "closed" })));
        });
    });

/**
 * Inspect TLS certificate chain for a hostname:port using a dedicated TLS socket.
 * Used by the Bun fetch HTTP path, which cannot attach cert data to the request.
 */
export const inspectRemoteCertificate: (
    hostname: string,
    port?: number,
    timeoutMs?: number,
    tunnel?: Socket
) => Effect.Effect<CertificateCheckResult | null> = Effect.fnUntraced(
    function* (hostname: string, port = 443, timeoutMs = 10_000, tunnel?: Socket) {
        if (!hostname) {
            tunnel?.destroy();
            return null;
        }

        const none: CertificateCheckResult | null = null;
        const inspect = Effect.acquireUseRelease(
            openTlsSocket(hostname, port, tunnel),
            (socket) =>
                awaitHandshake(socket).pipe(
                    Effect.flatMap((connected) =>
                        checkCertificate(connected).pipe(
                            Effect.catch((error) =>
                                Effect.logDebug(
                                    `Certificate inspection failed for ${hostname}:${port}: ${error.message}`
                                ).pipe(Effect.as(none))
                            )
                        )
                    )
                ),
            // Deferring past the synchronous `secureConnect` callback lets Bun close the underlying socket cleanly.
            (socket) =>
                Effect.andThen(
                    Effect.yieldNow,
                    Effect.sync(() => socket.destroy())
                )
        );

        return yield* inspect.pipe(
            Effect.timeoutOrElse({
                duration: Math.max(0, timeoutMs),
                orElse: () => Effect.succeed(none),
            }),
            Effect.catch((error) => {
                if (error.phase === "connect") {
                    return Effect.logDebug(`Certificate connect failed for ${hostname}:${port}: ${error.message}`).pipe(
                        Effect.as(none)
                    );
                }
                if (error.phase === "socket") {
                    return Effect.logDebug(`Certificate socket error for ${hostname}:${port}: ${error.message}`).pipe(
                        Effect.as(none)
                    );
                }
                return Effect.succeed(none);
            })
        );
    },
    Effect.annotateLogs(logModule("cert"))
);

/**
 * Checks if the certificate is valid for the provided hostname.
 * Defaults to true if input is empty or not provided.
 */
export function checkCertificateHostname(
    certBuffer: string | Buffer | Uint8Array | null | undefined,
    hostname: string | null | undefined
): boolean {
    if (!certBuffer || !hostname) {
        return true;
    }

    const certObject = new X509Certificate(certBuffer);
    return certObject.checkHost(hostname) !== undefined;
}

/** Returns a set of SHA256 fingerprints for all known root certificates. */
export const rootCertificatesFingerprints = (): Set<string> => {
    const fingerprints = tls.rootCertificates.map((cert) => {
        const certLines = cert.split("\n");
        certLines.shift();
        certLines.pop();
        const certBody = certLines.join("");
        const buf = Buffer.from(certBody, "base64");

        const shasum = crypto.createHash("sha256");
        shasum.update(buf);

        return shasum
            .digest("hex")
            .toUpperCase()
            .replaceAll(/(.{2})(?!$)/g, "$1:");
    });

    return new Set([...fingerprints, ...ISRG_CROSS_SIGNED_FINGERPRINTS]);
};
