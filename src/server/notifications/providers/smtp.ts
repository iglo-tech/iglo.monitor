import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import nodemailer from "nodemailer";
import type { SendMailOptions } from "nodemailer";
import { DeliveryFailed } from "@/server/notifications/delivery-failed";
import { renderTemplate } from "@/server/notifications/message";
import { anySetting, defineProvider, parseHeaders, textSetting } from "@/server/notifications/provider";
import { logModule } from "@/server/services/logging";

const addressSetting = Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Array(Schema.String)])));
const numberOrText = Schema.optional(Schema.NullOr(Schema.Union([Schema.Number, Schema.String])));

const Settings = Schema.Struct({
    smtpHost: textSetting,
    smtpPort: numberOrText,
    smtpSecure: anySetting,
    smtpIgnoreSTARTTLS: anySetting,
    smtpIgnoreTLSError: anySetting,
    smtpUsername: numberOrText,
    smtpPassword: numberOrText,
    smtpDkimDomain: textSetting,
    smtpDkimKeySelector: textSetting,
    smtpDkimPrivateKey: textSetting,
    smtpDkimHashAlgo: textSetting,
    smtpDkimheaderFieldNames: textSetting,
    smtpDkimskipFields: textSetting,
    smtpAdditionalHeaders: anySetting,
    smtpFrom: addressSetting,
    smtpTo: addressSetting,
    smtpCC: addressSetting,
    smtpBCC: addressSetting,
    customSubject: textSetting,
    customBody: textSetting,
    htmlBody: anySetting,
});

/** The number 0 means no value. */
const textOf = (value: string | number | null | undefined) => (value ? String(value) : undefined);
const addressesOf = (value: string | ReadonlyArray<string> | null | undefined) =>
    typeof value === "string" ? value : value ? [...value] : undefined;

export default defineProvider(
    "smtp",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const { text, monitor, heartbeat } = message;
        const isUnencrypted = !settings.smtpSecure && Boolean(settings.smtpIgnoreSTARTTLS);
        if (isUnencrypted) {
            yield* Effect.logWarning(
                `SMTP notification using unencrypted connection (STARTTLS disabled) to ${settings.smtpHost}:${settings.smtpPort}`
            ).pipe(Effect.annotateLogs(logModule("notification")));
        }
        const headers = settings.smtpAdditionalHeaders ? yield* parseHeaders(settings.smtpAdditionalHeaders) : [];

        // Only an alert and a test message have a template. Text that ends with whitespace often counts as spam.
        const hasTemplates = (monitor && heartbeat) || text.endsWith("Testing");
        const customSubject = (hasTemplates && settings.customSubject?.trim()) || "";
        const customBody = (hasTemplates && settings.customBody?.trim()) || "";
        const subject = customSubject ? yield* renderTemplate(customSubject, message) : text;
        const plainBody = heartbeat ? `${text}\nTime (${heartbeat.timezone}): ${heartbeat.localDateTime}` : text;
        const body = customBody ? yield* renderTemplate(customBody, message) : plainBody;

        yield* Effect.tryPromise({
            try: (signal) =>
                nodemailer
                    .createTransport({
                        host: settings.smtpHost ?? undefined,
                        port: settings.smtpPort ?? undefined,
                        // Without a value, port 465 means a secure connection.
                        secure: settings.smtpSecure === undefined ? undefined : Boolean(settings.smtpSecure),
                        ...(isUnencrypted
                            ? { ignoreTLS: true }
                            : { tls: { rejectUnauthorized: !settings.smtpIgnoreTLSError } }),
                        ...(settings.smtpDkimDomain && {
                            dkim: {
                                domainName: settings.smtpDkimDomain,
                                keySelector: settings.smtpDkimKeySelector ?? undefined,
                                privateKey: settings.smtpDkimPrivateKey ?? undefined,
                                hashAlgo: settings.smtpDkimHashAlgo ?? undefined,
                                headerFieldNames: settings.smtpDkimheaderFieldNames ?? undefined,
                                skipFields: settings.smtpDkimskipFields ?? undefined,
                            },
                        }),
                        ...((settings.smtpUsername || settings.smtpPassword) && {
                            auth: { user: textOf(settings.smtpUsername), pass: textOf(settings.smtpPassword) },
                        }),
                    })
                    .sendMail({
                        from: addressesOf(settings.smtpFrom),
                        cc: addressesOf(settings.smtpCC),
                        bcc: addressesOf(settings.smtpBCC),
                        to: addressesOf(settings.smtpTo),
                        subject,
                        signal,
                        // The library makes text of every JSON value.
                        headers: Object.fromEntries(headers) as SendMailOptions["headers"],
                        [customBody && settings.htmlBody ? "html" : "text"]: body,
                    }),
            catch: DeliveryFailed.from,
        });
        return "Sent Successfully.";
    })
);
