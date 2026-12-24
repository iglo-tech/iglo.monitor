import fs from "node:fs";
import { createSecureContext } from "node:tls";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import { AppConfig } from "@/server/services/app-config";
import type { AppConfigValues, OptionValue } from "@/server/services/app-config";
import { errorMessage } from "@/server/services/error-message";

export class ListenerTlsError extends Schema.TaggedError<ListenerTlsError>()("ListenerTlsError", {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
}) {}

/** An empty or missing value on the command line is a mistake, not a choice of plain HTTP. */
const requireValue = (option: string, value: OptionValue) =>
    value === "" || typeof value === "boolean"
        ? Effect.fail(new ListenerTlsError({ message: `${option} needs a value.` }))
        : Effect.succeed(value);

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
export const readListenerTls = Effect.fn("readListenerTls")(function* (options: AppConfigValues["tls"]) {
    const sslKey = yield* requireValue("--ssl-key", options.sslKey);
    const sslCert = yield* requireValue("--ssl-cert", options.sslCert);
    const passphrase = yield* requireValue("--ssl-key-passphrase", Redacted.value(options.sslKeyPassphrase));

    if (sslKey === undefined && sslCert === undefined) {
        return undefined;
    }
    if (sslKey === undefined || sslCert === undefined) {
        return yield* new ListenerTlsError({
            message: "HTTPS needs a file path in both --ssl-key and --ssl-cert (or their environment variables).",
        });
    }

    const key = yield* readPem("--ssl-key", sslKey);
    const cert = yield* readPem("--ssl-cert", sslCert);
    yield* checkUsable(
        { key, passphrase },
        `The --ssl-key file is not a valid key, or the passphrase is wrong: ${sslKey}`
    );
    yield* checkUsable({ cert }, `The --ssl-cert file is not a valid certificate: ${sslCert}`);
    yield* checkUsable(
        { key, cert, passphrase },
        `The --ssl-key file ${sslKey} does not belong to the --ssl-cert file ${sslCert}`
    );
    return { key, cert, passphrase };
});

/** The certificate and key of the listener, read once when the server starts. */
export class ListenerTls extends Context.Service<
    ListenerTls,
    { readonly options: { key: string; cert: string; passphrase: string | undefined } | undefined }
>()("iglo.monitor/ListenerTls") {
    static readonly layer = Layer.effect(
        ListenerTls,
        Effect.gen(function* () {
            const { tls } = yield* AppConfig;
            return { options: yield* readListenerTls(tls) };
        })
    );
}
