import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import net from "node:net";
import tls from "node:tls";
import { UP } from "@/constants";
import { observeUntil } from "@/server/certificate-observer";
import type { CertificateMonitor, CertificateObserver } from "@/server/certificate-observer";
import { CheckError, checkError } from "@/server/connection-error";
import { CheckFailed, checkFailed } from "@/server/monitor-types/check";
import type { MonitorCheck } from "@/server/monitor-types/check";
import { attempt, withConnection } from "@/server/monitor-types/connection";
import { pending } from "@/server/monitor-types/pending";
import { checkCertificate, parsePeerCertificate } from "@/server/tls-cert";
import type { CertificateCheckResult, PeerCertificateLink } from "@/server/tls-cert";

/**
 * TLS alert codes, see https://www.iana.org/assignments/tls-parameters/tls-parameters.xhtml#tls-parameters-6
 */
const TLS_ALERT_CODES = new Map([
    [0, "close_notify"],
    [10, "unexpected_message"],
    [20, "bad_record_mac"],
    [21, "decryption_failed"],
    [22, "record_overflow"],
    [30, "decompression_failure"],
    [40, "handshake_failure"],
    [41, "no_certificate"],
    [42, "bad_certificate"],
    [43, "unsupported_certificate"],
    [44, "certificate_revoked"],
    [45, "certificate_expired"],
    [46, "certificate_unknown"],
    [47, "illegal_parameter"],
    [48, "unknown_ca"],
    [49, "access_denied"],
    [50, "decode_error"],
    [51, "decrypt_error"],
    [60, "export_restriction"],
    [70, "protocol_version"],
    [71, "insufficient_security"],
    [80, "internal_error"],
    [86, "inappropriate_fallback"],
    [90, "user_canceled"],
    [100, "no_renegotiation"],
    [109, "missing_extension"],
    [110, "unsupported_extension"],
    [111, "certificate_unobtainable"],
    [112, "unrecognized_name"],
    [113, "bad_certificate_status_response"],
    [114, "bad_certificate_hash_value"],
    [115, "unknown_psk_identity"],
    [116, "certificate_required"],
    [120, "no_application_protocol"],
]);

/** Far more than the 512 characters that SMTP allows a line of a reply. */
const REPLY_LENGTH = 1000;
/** A server can refuse a client after the handshake, as TLS 1.3 does without a client certificate. */
const LATE_ALERT_MS = 1000;
/** A server that says nothing this long is asked as an XMPP server. */
const BANNER_MS = 1500;
const DEFAULT_ALERT_PORT = 443;

/**
 * The number of the TLS alert that an error names. Bun gives the name, such as `TLSV1_ALERT_UNKNOWN_CA`, and other
 * libraries give the number.
 */
export function parseTlsAlertNumber(message: string) {
    const number = /alert number (\d+)/i.exec(message)?.[1];
    if (number !== undefined) {
        return Number(number);
    }
    const name = /_ALERT_([A-Z_]+)/.exec(message)?.[1]?.toLowerCase();
    return [...TLS_ALERT_CODES].find(([, known]) => known === name)?.[0] ?? null;
}

export const getTlsAlertName = (number: number) => TLS_ALERT_CODES.get(number) ?? `unknown_alert_${number}`;

/** Any value, because an imported database can hold anything. */
const PortSettings = Schema.Struct({
    id: Schema.Number,
    name: Schema.Unknown,
    url: Schema.Unknown,
    hostname: Schema.Unknown,
    port: Schema.NullOr(Schema.Number),
    timeout: Schema.Number,
    expected_tls_alert: Schema.Unknown,
    smtp_security: Schema.Unknown,
    expiry_notification: Schema.Boolean,
    ignore_tls: Schema.Boolean,
    tls_cert: Schema.Unknown,
    tls_key: Schema.Unknown,
    tls_ca: Schema.Unknown,
});
type PortSettings = typeof PortSettings.Type;

/** Without a name, the libraries connect to this machine. */
const hostOf = ({ hostname }: PortSettings) => (typeof hostname === "string" ? hostname : undefined);

/** The name that TLS asks the server for. An address is not one. */
const serverName = (hostname: string | undefined) => (hostname && net.isIP(hostname) ? undefined : hostname);

const destroy = ({ socket }: { readonly socket: net.Socket }) => socket.destroy();
/** Says goodbye to the server once it has answered. */
const goodbye = ({ socket }: { readonly socket: net.Socket }) => Effect.sync(() => void socket.end());

/** Connects to the port. `done` gives the milliseconds that it took. */
function dial(port: number, host: string | undefined, timeoutMs: number) {
    const start = Date.now();
    const socket = net.connect({ port, host });
    const { outcome, succeed, fail } = pending<number>();
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => {
        succeed(Date.now() - start);
    });
    socket.once("timeout", () => {
        fail(new CheckError("Connection timed out"));
    });
    socket.on("error", fail);
    return { socket, outcome };
}

/**
 * Reads the answer to `EHLO`, whose lines can arrive one by one. It keeps only the start of it, so that a port that
 * sends without end cannot fill the memory. Returns nothing until the answer has ended.
 */
function ehloReader() {
    let partial = "";
    let start = "";
    let offersStartTls = false;
    return (data: string) => {
        const lines = (partial + data).split("\n");
        partial = lines.pop() ?? "";
        for (const line of lines.map((text) => text.replace(/\r$/, ""))) {
            // The rest of a long greeting.
            if (!line.startsWith("220")) {
                start = `${start}${line}\r\n`.slice(0, REPLY_LENGTH);
                offersStartTls ||= /^250[ -]STARTTLS\s*$/i.test(line);
                // The last line has no dash after the code. A line without a code is not SMTP.
                if (!/^\d{3}-/.test(line)) {
                    return { offersStartTls: offersStartTls && /^250( |$)/.test(line), start };
                }
            }
        }
        if (partial.length > REPLY_LENGTH) {
            return { offersStartTls: false, start: partial.slice(0, REPLY_LENGTH) };
        }
    };
}

/** Speaks SMTP, IMAP or XMPP up to the point where the TLS handshake starts. */
function startTls(port: number, host: string | undefined, timeoutMs: number) {
    const socket = net.connect({ port, host });
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    let readEhlo: ReturnType<typeof ehloReader> | undefined;

    const { outcome, succeed, fail } = pending<void>();
    const settle = () => {
        for (const timer of timers) {
            clearTimeout(timer);
        }
        socket.setTimeout(0);
    };
    const ready = () => {
        settle();
        socket.removeAllListeners("data");
        socket.removeAllListeners("error");
        succeed();
    };
    const refuse = (reason: unknown) => {
        settle();
        socket.destroy();
        fail(reason);
    };
    const timedOut = () => refuse("Connection timed out");

    socket.on("data", (data) => {
        const response = data.toString();
        const lower = response.toLowerCase();
        clearTimeout(timers[1]);
        if (readEhlo) {
            const answer = readEhlo(response);
            if (answer) {
                readEhlo = undefined;
                if (answer.offersStartTls) {
                    socket.write("STARTTLS\r\n");
                } else {
                    refuse(`Unexpected response: ${answer.start}`);
                }
            }
        } else if (lower.includes("start tls") || lower.includes("begin tls")) {
            ready();
        } else if (response.startsWith("* OK") || /CAPABILITY.+STARTTLS/.test(response)) {
            socket.write("a001 STARTTLS\r\n");
        } else if (/220\s+2\.0\.0\s+ready/i.test(response) || lower.includes("ready to start tls")) {
            ready();
        } else if (response.startsWith("220") || response.includes("ESMTP")) {
            readEhlo = ehloReader();
            socket.write(`EHLO ${String(host)}\r\n`);
        } else if (lower.includes("<proceed")) {
            ready();
        } else if (lower.includes("<starttls")) {
            socket.write('<starttls xmlns="urn:ietf:params:xml:ns:xmpp-tls"/>');
        } else if (!lower.includes("<stream:stream") && !lower.includes("</stream:stream>")) {
            refuse(`Unexpected response: ${response}`);
        }
    });
    socket.on("error", refuse);
    socket.setTimeout(timeoutMs, timedOut);
    timers.push(
        setTimeout(timedOut, timeoutMs),
        // No banner. Could be an XMPP server.
        setTimeout(
            () =>
                socket.write(
                    `<stream:stream to='${String(host)}' xmlns='jabber:client' xmlns:stream='http://etherx.jabber.org/streams' version='1.0'>`
                ),
            BANNER_MS
        )
    );
    return { socket, timers, outcome };
}

/** Reads the certificate, over an open connection if there is one. */
function handshake(options: tls.ConnectionOptions, timeoutMs: number) {
    const socket: tls.TLSSocket = tls.connect(options);
    const { outcome, succeed, fail } = pending<tls.TLSSocket>();
    socket.on("secureConnect", () => {
        succeed(socket);
    });
    socket.on("error", fail);
    socket.setTimeout(timeoutMs, () => {
        socket.destroy();
        fail(new CheckError("Connection timed out"));
    });
    return { socket, outcome };
}

interface AlertAnswer {
    /** Whether the server let the client in. */
    readonly isAccepted: boolean;
    readonly ping: number;
    readonly peer: { readonly certificate: PeerCertificateLink; readonly authorized: boolean } | null;
    readonly message: string;
}

/** Connects with TLS and waits for an alert, also for a short time after the handshake. */
function awaitAlert(options: tls.ConnectionOptions, timeoutMs: number, readsCertificate: boolean) {
    const start = Date.now();
    const socket: tls.TLSSocket = tls.connect(options);
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    let accepted: AlertAnswer | undefined;

    const { outcome, succeed, fail } = pending<AlertAnswer>();
    const settle = (answer: AlertAnswer) => {
        for (const timer of timers) {
            clearTimeout(timer);
        }
        succeed(answer);
    };
    const timedOut = () => {
        if (accepted) {
            settle(accepted);
            return;
        }
        socket.destroy();
        fail(new CheckError("TLS connection timed out"));
    };
    timers.push(setTimeout(timedOut, timeoutMs));
    socket.on("timeout", timedOut);
    socket.on("secureConnect", () => {
        const ping = Date.now() - start;
        // The limit of the handshake has done its work: the late alert gets the whole of its own time.
        for (const timer of timers) {
            clearTimeout(timer);
        }
        socket.setTimeout(0);
        let peer: AlertAnswer["peer"] = null;
        if (readsCertificate) {
            try {
                peer = { certificate: socket.getPeerCertificate(true), authorized: Boolean(socket.authorized) };
            } catch {
                // The alert is what counts.
            }
        }
        accepted = { isAccepted: true, ping, peer, message: "" };
        // An alert is only read while the socket flows.
        socket.resume();
        timers.push(setTimeout(timedOut, LATE_ALERT_MS));
    });
    socket.on("end", () => accepted && settle(accepted));
    socket.on("error", (error: Error) =>
        settle({
            isAccepted: false,
            ping: accepted?.ping ?? Date.now() - start,
            peer: accepted?.peer ?? null,
            message: error.message || String(error),
        })
    );
    return { socket, timers, outcome };
}

const clearAll = ({ socket, timers }: { readonly socket: net.Socket; readonly timers: ReadonlyArray<Timer> }) => {
    for (const timer of timers) {
        clearTimeout(timer);
    }
    socket.destroy();
};

/** Asks a TCP port. It can also look at the certificate, or expect the server to send a TLS alert. */
export const makePortCheck = (certificates: CertificateObserver): MonitorCheck<PortSettings> => {
    const observe = (settings: PortSettings, info: Parameters<CertificateObserver["observe"]>[1]) => {
        const monitor: CertificateMonitor = {
            id: settings.id,
            name: String(settings.name),
            url: typeof settings.url === "string" ? settings.url : null,
            getIgnoreTls: () => settings.ignore_tls,
            isEnabledExpiryNotification: () => settings.expiry_notification,
        };
        // A stop ends the wait for the notices, not a notice that is on its way.
        return attempt((signal) => observeUntil(certificates, signal).observe(monitor, info));
    };

    const checkAlert = Effect.fnUntraced(function* (settings: PortSettings, expected: unknown) {
        const host = hostOf(settings);
        const timeoutMs = settings.timeout * 1000;
        const options: tls.ConnectionOptions & { timeout: number } = {
            host,
            port: settings.port || DEFAULT_ALERT_PORT,
            servername: serverName(host),
            rejectUnauthorized: !settings.ignore_tls,
            timeout: timeoutMs,
        };
        // A client certificate, to test a server that asks for one.
        if (settings.tls_cert && settings.tls_key) {
            options.cert = String(settings.tls_cert);
            options.key = String(settings.tls_key);
            if (settings.tls_ca) {
                options.ca = String(settings.tls_ca);
            }
        }

        const answer = yield* withConnection(
            {
                name: "TLS",
                open: Effect.try({
                    try: () => awaitAlert(options, timeoutMs, settings.expiry_notification),
                    catch: checkFailed,
                }),
                cut: (connection) => clearAll(connection),
            },
            timeoutMs + LATE_ALERT_MS,
            (connection) => Effect.tap(connection.outcome, () => goodbye(connection))
        );
        const { ping } = answer;
        const failed = (error: CheckError) =>
            new CheckFailed({ message: error.message, cause: error, findings: { ping } });
        if (answer.peer) {
            const info: CertificateCheckResult | null = yield* parsePeerCertificate(
                answer.peer.certificate,
                answer.peer.authorized
            ).pipe(Effect.catch(() => Effect.succeed(null)));
            if (info) {
                yield* observe(settings, info).pipe(
                    Effect.mapError(({ message, cause }) => new CheckFailed({ message, cause, findings: { ping } }))
                );
            }
        }

        const number = answer.isAccepted ? null : parseTlsAlertNumber(answer.message);
        const name = number === null ? null : getTlsAlertName(number);
        if (name === expected) {
            return { status: UP, msg: `TLS alert received as expected: ${name} (${number})`, ping };
        }
        if (answer.isAccepted) {
            return yield* failed(
                checkError`Expected TLS alert '${expected}' but connection succeeded. The server accepted the connection without requiring a client certificate.`
            );
        }
        return yield* failed(
            number === null
                ? checkError`Expected TLS alert '${expected}' but got unexpected error: ${answer.message}`
                : checkError`Expected TLS alert '${expected}' but received '${name}' (${number})`
        );
    });

    const checkCertificateOf = Effect.fnUntraced(function* (settings: PortSettings, port: number) {
        const host = hostOf(settings);
        const timeoutMs = settings.timeout * 1000;
        let options: tls.ConnectionOptions = { host, port, servername: serverName(host) };
        if (settings.smtp_security === "starttls") {
            const plain = yield* withConnection(
                {
                    name: "STARTTLS",
                    open: Effect.try({ try: () => startTls(port, host, timeoutMs), catch: checkFailed }),
                    cut: (connection) => clearAll(connection),
                },
                timeoutMs,
                (connection) => Effect.as(connection.outcome, connection.socket)
            );
            // The certificate is checked against the host, also without a server name.
            options = { socket: plain, host, servername: serverName(host) };
        }

        // The time limit is for the handshake only: a slow notice must not turn a healthy target down.
        yield* Effect.gen(function* () {
            const info = yield* withConnection(
                {
                    name: "TLS",
                    open: Effect.try({ try: () => handshake(options, timeoutMs), catch: checkFailed }),
                    cut: (connection) => destroy(connection),
                },
                timeoutMs,
                (connection) =>
                    Effect.flatMap(connection.outcome, (socket) =>
                        checkCertificate(socket).pipe(
                            Effect.mapError((error) => checkFailed(error)),
                            Effect.tap(() => goodbye(connection))
                        )
                    )
            );
            yield* observe(settings, info ?? {});
            if (!info?.valid) {
                return yield* checkFailed(new CheckError("Certificate is invalid"));
            }
            return info;
        }).pipe(
            Effect.mapError(({ cause }) => {
                const reason = cause instanceof Error ? cause : new CheckError("Unknown error");
                return checkFailed(checkError`TLS Connection failed: ${reason}`);
            })
        );
    });

    return {
        config: PortSettings,
        check: Effect.fnUntraced(function* (settings) {
            const expected = settings.expected_tls_alert;
            if (expected && expected !== "none") {
                return yield* checkAlert(settings, expected);
            }

            const host = hostOf(settings);
            // A port that is not set is refused.
            const port = settings.port ?? -1;
            const timeoutMs = settings.timeout * 1000;
            const ping = yield* withConnection(
                {
                    name: "TCP",
                    open: Effect.try({ try: () => dial(port, host, timeoutMs), catch: checkFailed }),
                    cut: (connection) => destroy(connection),
                },
                timeoutMs,
                (connection) => Effect.tap(connection.outcome, () => goodbye(connection))
            ).pipe(Effect.mapError(() => checkFailed(new CheckError("Connection failed"))));

            const secure = settings.smtp_security === "secure" || settings.smtp_security === "starttls";
            if (secure && settings.expiry_notification) {
                yield* checkCertificateOf(settings, port).pipe(
                    Effect.mapError(({ message, cause }) => new CheckFailed({ message, cause, findings: { ping } }))
                );
            }
            // Only now, so that a failed TLS check is not stored as up.
            return { status: UP, msg: `${ping} ms`, ping };
        }),
    };
};
