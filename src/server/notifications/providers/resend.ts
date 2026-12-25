import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { failWithNumber } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider, textSetting } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    resendApiKey: anySetting,
    resendFromEmail: Schema.String,
    resendFromName: textSetting,
    resendToEmail: anySetting,
    resendSubject: anySetting,
});

export default defineProvider(
    "Resend",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        const { status } = yield* http.post(
            "https://api.resend.com/emails",
            {
                from: `${settings.resendFromName?.trim() || "iglo.monitor"} <${settings.resendFromEmail.trim()}>`,
                to: settings.resendToEmail,
                subject: settings.resendSubject || "Notification from Your iglo.monitor",
                text,
            },
            {
                headers: {
                    Authorization: `Bearer ${String(settings.resendApiKey)}`,
                    "Content-Type": "application/json",
                },
            }
        );
        return status === 200 ? "Sent Successfully." : yield* failWithNumber("Unexpected status code: ", status, "");
    })
);
