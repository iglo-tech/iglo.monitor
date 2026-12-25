import { failWith } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Settings = Schema.Struct({
    smspartnerApikey: anySetting,
    smspartnerSenderName: Schema.String,
    smspartnerPhoneNumber: anySetting,
});

const isSuccess = Schema.is(Schema.Struct({ success: Schema.Literal(true) }));

export default defineProvider(
    "SMSPartner",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        const { data } = yield* http.post(
            "https://api.smspartner.fr/v1/send",
            {
                apiKey: settings.smspartnerApikey,
                sender: settings.smspartnerSenderName.slice(0, 11),
                phoneNumbers: settings.smspartnerPhoneNumber,
                // Only ASCII, and at most 639 characters.
                message: text.replaceAll(/\P{ASCII}/gu, "").slice(0, 639),
            },
            {
                headers: {
                    "Content-Type": "application/json",
                    "cache-control": "no-cache",
                    Accept: "application/json",
                },
            }
        );
        if (!isSuccess(data)) {
            return yield* failWith("SMSPartner reported an error", data);
        }
        return "Sent Successfully.";
    })
);
