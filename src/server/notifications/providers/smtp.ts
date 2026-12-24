import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import nodemailer from "nodemailer";
import type { SendMailOptions } from "nodemailer";
import { tryDelivery } from "@/server/notifications/delivery-failed";
import { renderTemplate } from "@/server/notifications/message";
import { anySetting, defineProvider, parseHeaders, textSetting } from "@/server/notifications/provider";
import { logModule } from "@/server/services/logging";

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
    smtpFrom: anySetting,
    smtpTo: anySetting,
    smtpCC: anySetting,
    smtpBCC: anySetting,
    customSubject: textSetting,
    customBody: textSetting,
    htmlBody: anySetting,
});

/** The number 0 means no value. */
const textOf = (value: string | number | null | undefined) => (value ? String(value) : undefined);

export default defineProvider(
    "smtp",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const { text, monitor, heartbeat } = message;
        const isUnencrypted = !settings.smtpSecure && Boolean(settings.smtpIgnoreSTARTTLS);
        if (isUnencrypted) {
            yield* Effect.logWarning("SMTP notification using unencrypted connection (STARTTLS disabled)").pipe(
                Effect.annotateLogs(logModule("notification"))
            );
        }
        const headers = settings.smtpAdditionalHeaders ? yield* parseHeaders(settings.smtpAdditionalHeaders) : [];

        // Only an alert and a test message have a template. Text that ends with whitespace often counts as spam.
        const hasTemplates = (monitor && heartbeat) || text.endsWith("Testing");
        const customSubject = (hasTemplates && settings.customSubject?.trim()) || "";
        const customBody = (hasTemplates && settings.customBody?.trim()) || "";
        const subject = customSubject ? yield* renderTemplate(customSubject, message) : text;
        const plainBody = heartbeat ? `${text}\nTime (${heartbeat.timezone}): ${heartbeat.localDateTime}` : text;
        const body = customBody ? yield* renderTemplate(customBody, message) : plainBody;

        yield* tryDelivery((signal) =>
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
                    // The library accepts text, objects and lists as addresses, and makes text of every header.
                    ...({
                        from: settings.smtpFrom,
                        cc: settings.smtpCC,
                        bcc: settings.smtpBCC,
                        to: settings.smtpTo,
                        headers: Object.fromEntries(headers),
                    } as Pick<SendMailOptions, "from" | "cc" | "bcc" | "to" | "headers">),
                    subject,
                    signal,
                    [customBody && settings.htmlBody ? "html" : "text"]: body,
                })
        );
        return "Sent Successfully.";
    })
);
