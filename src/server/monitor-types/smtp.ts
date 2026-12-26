import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import SMTPConnection from "nodemailer/lib/smtp-connection";
import { UP } from "@/constants";
import { checkError } from "@/server/connection-error";
import { checkFailed } from "@/server/monitor-types/check";
import type { MonitorCheck } from "@/server/monitor-types/check";
import { withConnection } from "@/server/monitor-types/connection";
import { pending } from "@/server/monitor-types/pending";
import { readableError } from "@/server/readable-error";

/** How long the server has to answer the goodbye. The result of the check waits for it. */
const GOODBYE_MS = 1000;

const SmtpSettings = Schema.Struct({
    /** Without a host, the library asks this machine. */
    hostname: Schema.NullOr(Schema.String),
    port: Schema.NullOr(Schema.Number),
    smtp_security: Schema.Unknown,
    timeout: Schema.Number,
});

function openConnection({ hostname, port, smtp_security, timeout }: typeof SmtpSettings.Type) {
    const timeoutMs = timeout * 1000;
    const phaseTimeout = Math.max(1, timeoutMs / 2);
    const connection = new SMTPConnection({
        port: port || 25,
        ...(hostname !== null && { host: hostname }),
        secure: smtp_security === "secure", // use SMTPS (not STARTTLS)
        ignoreTLS: smtp_security === "nostarttls", // don't use STARTTLS even if it's available
        requireTLS: smtp_security === "starttls", // use STARTTLS or fail
        // Covers the DNS lookup, connecting, the greeting and STARTTLS together.
        connectionTimeout: timeoutMs,
        greetingTimeout: phaseTimeout,
        socketTimeout: phaseTimeout,
        // Closing destroys the socket, instead of waiting for the server to close its side.
        socketCloseTimeout: 0,
    });
    const { outcome, succeed, fail } = pending<void>();
    connection.on("error", fail);
    connection.on("end", () => {
        fail(new Error("Connection closed"));
    });
    let isGreeted = false;
    const connect = () =>
        connection.connect((error) => {
            if (error) {
                fail(error);
            } else {
                isGreeted = true;
                succeed();
            }
        });
    return { connection, connect, outcome, isGreeted: () => isGreeted };
}

const sayGoodbye = (connection: SMTPConnection) =>
    Effect.callback<void>((resume) => {
        if (connection.destroyed) {
            resume(Effect.void);
            return;
        }
        connection.once("end", () => resume(Effect.void));
        connection.quit();
    }).pipe(Effect.timeoutOption(GOODBYE_MS));

/** Greets a mail server, and does not log in. */
export const smtpCheck: MonitorCheck<typeof SmtpSettings.Type> = {
    config: SmtpSettings,
    check: Effect.fnUntraced(function* (settings) {
        const start = yield* Clock.currentTimeMillis;
        const ping = yield* withConnection(
            {
                name: "SMTP",
                open: Effect.try({ try: () => openConnection(settings), catch: checkFailed }),
                close: ({ connection, isGreeted }) => (isGreeted() ? sayGoodbye(connection) : Effect.void),
                // Also ends a lookup: the library does not connect after it.
                cut: ({ connection }) => connection.close(),
            },
            settings.timeout * 1000,
            ({ connect, outcome }) =>
                Effect.sync(connect).pipe(
                    Effect.andThen(outcome),
                    Effect.mapError(({ cause }) => {
                        const reason = readableError(cause);
                        return checkFailed(checkError`SMTP connection doesn't verify: ${reason.name}: ${reason}`);
                    }),
                    Effect.andThen(Clock.currentTimeMillis),
                    Effect.map((now) => now - start)
                )
        );
        return { status: UP, msg: "SMTP connection verifies successfully", ping };
    }),
};
