import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { failDelivery, failWith } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    serwersmsUsername: anySetting,
    serwersmsPassword: anySetting,
    serwersmsSenderName: anySetting,
    serwersmsRecipientType: anySetting,
    serwersmsGroupId: anySetting,
    serwersmsPhoneNumber: anySetting,
});

const readAnswer = Schema.decodeUnknownOption(
    Schema.Struct({ success: Schema.optional(Schema.Unknown), error: Schema.optional(Schema.Unknown) })
);
const readError = Schema.decodeUnknownOption(
    Schema.Struct({
        code: Schema.optional(Schema.Unknown),
        type: Schema.optional(Schema.Unknown),
        message: Schema.optional(Schema.Unknown),
    })
);

export default defineProvider(
    "serwersms",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        const { data } = yield* http.post(
            "https://api2.serwersms.pl/messages/send_sms",
            {
                username: settings.serwersmsUsername,
                password: settings.serwersmsPassword,
                text: text.replaceAll(/\P{ASCII}/gu, ""),
                sender: settings.serwersmsSenderName,
                ...(settings.serwersmsRecipientType === "group"
                    ? { group_id: settings.serwersmsGroupId }
                    : { phone: settings.serwersmsPhoneNumber }),
            },
            { headers: { "Content-Type": "application/json" } }
        );
        const answer = Option.getOrUndefined(readAnswer(data));
        if (!answer?.success) {
            if (!answer?.error) {
                return yield* failWith("SerwerSMS.pl API returned an unexpected response");
            }
            const error = Option.getOrUndefined(readError(answer.error));
            return yield* failDelivery(
                `SerwerSMS.pl API returned error code ${String(error?.code)} (${String(error?.type)}) with error message: ${String(error?.message)}`
            );
        }
        return "Sent Successfully.";
    })
);
