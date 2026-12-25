import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { failWith, failWithNumber } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    promosmsLogin: anySetting,
    promosmsPassword: anySetting,
    promosmsPhoneNumber: anySetting,
    promosmsSMSType: anySetting,
    promosmsSenderName: anySetting,
    promosmsAllowLongSMS: anySetting,
});

const readAnswer = Schema.decodeUnknownOption(
    Schema.Struct({ response: Schema.Struct({ status: Schema.optional(Schema.Unknown) }) })
);

export default defineProvider(
    "promosms",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        const isLong = settings.promosmsAllowLongSMS === undefined ? false : settings.promosmsAllowLongSMS;
        const ascii = text.replaceAll(/\P{ASCII}/gu, "");
        const login = `${String(settings.promosmsLogin)}:${String(settings.promosmsPassword)}`;
        const { data } = yield* http.post(
            "https://promosms.com/api/rest/v3_2/sms",
            {
                recipients: [settings.promosmsPhoneNumber],
                // One SMS, or four if long messages are allowed.
                text: ascii.slice(0, isLong ? 639 : 159),
                "long-sms": isLong,
                type: Number(settings.promosmsSMSType),
                sender: settings.promosmsSenderName,
            },
            {
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Basic ${Buffer.from(login).toString("base64")}`,
                    Accept: "text/json",
                },
            }
        );
        const answer = Option.getOrUndefined(readAnswer(data));
        if (answer === undefined) {
            return yield* failWith("PromoSMS did not confirm the message", data);
        }
        const { status } = answer.response;
        if (status !== 0) {
            return yield* failWithNumber("Something gone wrong. Api returned ", Number(status), ".");
        }
        return "Sent Successfully.";
    })
);
