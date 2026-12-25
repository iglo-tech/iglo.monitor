import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider, mailAddresses } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    sendgridApiKey: anySetting,
    sendgridFromEmail: Schema.String,
    sendgridToEmail: anySetting,
    sendgridCcEmail: anySetting,
    sendgridBccEmail: anySetting,
    sendgridSubject: anySetting,
});

export default defineProvider(
    "SendGrid",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        yield* http.post(
            "https://api.sendgrid.com/v3/mail/send",
            {
                personalizations: [
                    {
                        to: [{ email: settings.sendgridToEmail }],
                        cc: yield* mailAddresses(settings.sendgridCcEmail),
                        bcc: yield* mailAddresses(settings.sendgridBccEmail),
                    },
                ],
                from: { email: settings.sendgridFromEmail.trim() },
                subject: settings.sendgridSubject || "Notification from Your iglo.monitor",
                content: [{ type: "text/plain", value: text }],
            },
            {
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${String(settings.sendgridApiKey)}`,
                },
            }
        );
        return "Sent Successfully.";
    })
);
