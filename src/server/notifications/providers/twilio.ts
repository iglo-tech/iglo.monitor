import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Settings = Schema.Struct({
    twilioApiKey: anySetting,
    twilioAccountSID: anySetting,
    twilioAuthToken: anySetting,
    twilioToNumber: anySetting,
    twilioFromNumber: anySetting,
    twilioMessagingServiceSID: anySetting,
});

export default defineProvider(
    "twilio",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        const login = `${String(settings.twilioApiKey || settings.twilioAccountSID)}:${String(settings.twilioAuthToken)}`;
        const body = new URLSearchParams({
            To: String(settings.twilioToNumber),
            From: String(settings.twilioFromNumber),
            Body: text,
        });
        if (settings.twilioMessagingServiceSID) {
            body.append("MessagingServiceSid", String(settings.twilioMessagingServiceSID));
        }
        yield* http.post(
            `https://api.twilio.com/2010-04-01/Accounts/${String(settings.twilioAccountSID)}/Messages.json`,
            body,
            {
                headers: {
                    "Content-Type": "application/x-www-form-urlencoded;charset=utf-8",
                    Authorization: `Basic ${Buffer.from(login).toString("base64")}`,
                },
            }
        );
        return "Sent Successfully.";
    })
);
