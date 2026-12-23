import fs from "node:fs";
import { createSecureContext } from "node:tls";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { errorMessage } from "@/server/services/error-message";

type OptionValue = string | boolean | undefined;

interface TlsOptions {
    sslKey: OptionValue;
    sslCert: OptionValue;
    sslKeyPassphrase: OptionValue;
}

class ListenerTlsError extends Schema.TaggedError<ListenerTlsError>()("ListenerTlsError", {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
}) {}

const readPem = Effect.fn("readPem")(function* (option: string, file: string) {
    const content = yield* Effect.try({
        try: () => fs.readFileSync(file, "utf8"),
        catch: (cause) =>
            new ListenerTlsError({ message: `Cannot read the ${option} file: ${errorMessage(cause)}`, cause }),
    });
    // The TLS library accepts an empty value as "not set".
    if (content.trim() === "") {
        return yield* new ListenerTlsError({ message: `The ${option} file is empty: ${file}` });
    }
    return content;
});

const checkUsable = (context: { key?: string; cert?: string; passphrase?: string | undefined }, problem: string) =>
    Effect.try({
        try: () => createSecureContext(context),
        catch: (cause) => new ListenerTlsError({ message: `${problem} (${errorMessage(cause)})`, cause }),
    });

/**
 * The TLS settings for `Bun.serve`, or undefined when HTTPS is not configured. Fails instead of
 * letting the server fall back to plain HTTP.
 */
export const readListenerTls = Effect.fn("readListenerTls")(function* ({
    sslKey,
    sslCert,
    sslKeyPassphrase: passphrase,
}: TlsOptions) {
    if (!sslKey && !sslCert) {
        return undefined;
    }
    if (typeof sslKey !== "string" || typeof sslCert !== "string") {
        return yield* new ListenerTlsError({
            message: "HTTPS needs a file path in both --ssl-key and --ssl-cert (or their environment variables).",
        });
    }
    if (typeof passphrase === "boolean") {
        return yield* new ListenerTlsError({ message: "--ssl-key-passphrase needs a value." });
    }

    const key = yield* readPem("--ssl-key", sslKey);
    const cert = yield* readPem("--ssl-cert", sslCert);
    yield* checkUsable(
        { key, passphrase },
        `The --ssl-key file is not a valid key, or the passphrase is wrong: ${sslKey}`
    );
    yield* checkUsable({ cert }, `The --ssl-cert file is not a valid certificate: ${sslCert}`);
    yield* checkUsable({ key, cert, passphrase }, "The --ssl-key and --ssl-cert files do not belong together");
    return { key, cert, passphrase };
});
