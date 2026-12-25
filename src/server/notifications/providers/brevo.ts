import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { failWithNumber } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider, mailAddresses } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    brevoApiKey: anySetting,
    brevoFromEmail: Schema.String,
    brevoFromName: anySetting,
    brevoToEmail: anySetting,
    brevoCcEmail: anySetting,
    brevoBccEmail: anySetting,
    brevoSubject: anySetting,
});

export default defineProvider(
    "Brevo",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        const { status } = yield* http.post(
            "https://api.brevo.com/v3/smtp/email",
            {
                sender: { email: settings.brevoFromEmail.trim(), name: settings.brevoFromName || "iglo.monitor" },
                to: [{ email: settings.brevoToEmail }],
                subject: settings.brevoSubject || "Notification from Your iglo.monitor",
                htmlContent: `<html><head></head><body><p>${Bun.escapeHTML(text).replaceAll("\n", "<br>")}</p></body></html>`,
                cc: yield* mailAddresses(settings.brevoCcEmail),
                bcc: yield* mailAddresses(settings.brevoBccEmail),
            },
            {
                headers: {
                    Accept: "application/json",
                    "Content-Type": "application/json",
                    "api-key": String(settings.brevoApiKey),
                },
            }
        );
        return status === 201 ? "Sent Successfully." : yield* failWithNumber("Unexpected status code: ", status, "");
    })
);
