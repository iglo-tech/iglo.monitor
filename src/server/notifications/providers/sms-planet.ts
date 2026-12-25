import { failWith } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const Settings = Schema.Struct({
    smsplanetApiToken: anySetting,
    smsplanetSenderName: anySetting,
    smsplanetPhoneNumbers: Schema.String,
});

const readAnswer = Schema.decodeUnknownOption(Schema.Struct({ messageId: Schema.Unknown }));
const hasMessageId = (data: unknown) => Boolean(Option.getOrUndefined(readAnswer(data))?.messageId);

export default defineProvider(
    "SMSPlanet",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        const body = new URLSearchParams({
            from: String(settings.smsplanetSenderName),
            msg: text.replace("🔴", "❌"),
        });
        for (const number of settings.smsplanetPhoneNumbers.split(/[,;\n]/)) {
            if (number.trim()) {
                body.append("to", number.trim());
            }
        }
        const { data } = yield* http.post("https://api2.smsplanet.pl/sms", body, {
            headers: { Authorization: `Bearer ${String(settings.smsplanetApiToken)}` },
        });
        if (!hasMessageId(data)) {
            return yield* failWith("SMSPlanet server did not respond with the expected result", data);
        }
        return "Sent Successfully.";
    })
);
