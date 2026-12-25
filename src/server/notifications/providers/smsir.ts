import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Schema from "effect/Schema";
import { failWith } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, answerOf, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ smsirApiKey: anySetting, smsirNumber: Schema.String, smsirTemplate: anySetting });

/** A limit of SMS.ir. */
const MAX_MESSAGE_LENGTH = 20;

/** SMS.ir refuses a message also with status 200. 1 is its only code of success. */
const hasStatus = Schema.is(Schema.Struct({ status: Schema.Number }));

/** Without spaces the text keeps more of its meaning than cut off. */
function shorten(text: string) {
    const short = text.length > MAX_MESSAGE_LENGTH ? text.replaceAll(/\s/g, "") : text;
    return short.length > MAX_MESSAGE_LENGTH ? `${short.slice(0, MAX_MESSAGE_LENGTH - 1 - "...".length)}...` : short;
}

/** SMS.ir takes a 09xxxxxxxxx number without its zero. */
function formatMobile(mobile: string) {
    const isLocal =
        mobile.length === 11 &&
        mobile.startsWith("09") &&
        // As a stored number was always read.
        String(Number.parseInt(mobile)) === mobile.slice(1);
    return isLocal ? mobile.slice(1) : mobile;
}

export default defineProvider(
    "smsir",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        const headers = {
            "Content-Type": "application/json",
            Accept: "application/json",
            "X-API-Key": String(settings.smsirApiKey),
        };
        // Without a radix: a stored value can be hexadecimal.
        const templateId = Number.parseInt(String(settings.smsirTemplate));
        const value = shorten(text);
        const sendTo = Effect.fnUntraced(function* (mobile: string) {
            const response = yield* http.post(
                "https://api.sms.ir/v1/send/verify",
                { mobile, templateId, parameters: [{ name: "uptkumaalert", value }] },
                { headers }
            );
            const data = answerOf(response);
            if (hasStatus(data) && data.status !== 1) {
                return yield* failWith("SMS.ir did not accept the message", data);
            }
        });
        // All numbers at once. The first that failed decides, after all have ended.
        const results = yield* Effect.forEach(
            settings.smsirNumber.split(",").map(formatMobile),
            (mobile) => Effect.exit(sendTo(mobile)),
            { concurrency: "unbounded" }
        );
        const failure = results.find(Exit.isFailure);
        if (failure) {
            return yield* Effect.failCause(failure.cause);
        }
        return "Sent Successfully.";
    })
);
