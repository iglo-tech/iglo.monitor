import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import nodemailer from "nodemailer";
import type { SendMailOptions, SMTPTransportOptions } from "nodemailer";
import { failDelivery, failWith } from "@/server/notifications/delivery-failed";
import { renderTemplate } from "@/server/notifications/message";
import { anySetting, defineProvider, parseHeaders, templateSetting } from "@/server/notifications/provider";
import { logModule } from "@/server/services/logging";

const Settings = Schema.Struct({
    smtpHost: anySetting,
    smtpPort: anySetting,
    smtpSecure: anySetting,
    smtpIgnoreSTARTTLS: anySetting,
    smtpIgnoreTLSError: anySetting,
    smtpUsername: anySetting,
    smtpPassword: anySetting,
    smtpDkimDomain: anySetting,
    smtpDkimKeySelector: anySetting,
    smtpDkimPrivateKey: anySetting,
    smtpDkimHashAlgo: anySetting,
    smtpDkimheaderFieldNames: anySetting,
    smtpDkimskipFields: anySetting,
    smtpAdditionalHeaders: anySetting,
    smtpFrom: anySetting,
    smtpTo: anySetting,
    smtpCC: anySetting,
    smtpBCC: anySetting,
    customSubject: anySetting,
    customBody: anySetting,
    htmlBody: anySetting,
});

/** The mail server wants a login, and the library has no user name or no password for it. It then sends nothing. */
const isLoginIncomplete = Schema.is(Schema.Struct({ code: Schema.Literal("EAUTH"), command: Schema.Literal("API") }));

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
        const customSubject = hasTemplates ? yield* templateSetting(settings.customSubject) : "";
        const customBody = hasTemplates ? yield* templateSetting(settings.customBody) : "";
        const subject = customSubject ? yield* renderTemplate(customSubject, message) : text;
        const plainBody = heartbeat ? `${text}\nTime (${heartbeat.timezone}): ${heartbeat.localDateTime}` : text;
        const body = customBody ? yield* renderTemplate(customBody, message) : plainBody;

        yield* Effect.tryPromise((signal) =>
            nodemailer
                // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The library has a default for some values of a wrong type, and makes text or a number of others.
                .createTransport({
                    host: settings.smtpHost,
                    port: settings.smtpPort,
                    secure: settings.smtpSecure,
                    ...(isUnencrypted
                        ? { ignoreTLS: true }
                        : { tls: { rejectUnauthorized: !settings.smtpIgnoreTLSError } }),
                    ...(Boolean(settings.smtpDkimDomain) && {
                        dkim: {
                            domainName: settings.smtpDkimDomain,
                            keySelector: settings.smtpDkimKeySelector,
                            privateKey: settings.smtpDkimPrivateKey,
                            hashAlgo: settings.smtpDkimHashAlgo,
                            headerFieldNames: settings.smtpDkimheaderFieldNames,
                            skipFields: settings.smtpDkimskipFields,
                        },
                    }),
                    ...(Boolean(settings.smtpUsername || settings.smtpPassword) && {
                        auth: { user: settings.smtpUsername, pass: settings.smtpPassword },
                    }),
                } as SMTPTransportOptions)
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
        ).pipe(
            Effect.catch(({ cause }) =>
                isLoginIncomplete(cause)
                    ? failWith("The login to the mail server needs both a user name and a password")
                    : failDelivery(cause)
            )
        );
        return "Sent Successfully.";
    })
);
