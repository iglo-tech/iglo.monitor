import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { failDelivery, failWith } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    clicksendsmsLogin: anySetting,
    clicksendsmsPassword: anySetting,
    clicksendsmsToNumber: anySetting,
    clicksendsmsSenderName: anySetting,
});

const readAnswer = Schema.decodeUnknownOption(
    Schema.Struct({ data: Schema.Struct({ messages: Schema.NonEmptyArray(Schema.Unknown) }) })
);
const readMessage = Schema.decodeUnknownOption(Schema.Struct({ status: Schema.optional(Schema.Unknown) }));

export default defineProvider(
    "clicksendsms",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        const login = `${String(settings.clicksendsmsLogin)}:${String(settings.clicksendsmsPassword)}`;
        const { data } = yield* http.post(
            "https://rest.clicksend.com/v3/sms/send",
            {
                messages: [
                    {
                        body: text.replaceAll(/\P{ASCII}/gu, ""),
                        to: settings.clicksendsmsToNumber,
                        source: "iglo-monitor",
                        from: settings.clicksendsmsSenderName,
                    },
                ],
            },
            {
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Basic ${Buffer.from(login).toString("base64")}`,
                    Accept: "text/json",
                },
            }
        );
        const answer = readAnswer(data);
        if (Option.isNone(answer)) {
            return yield* failWith("ClickSend did not confirm the message", data);
        }
        const status = Option.getOrUndefined(readMessage(answer.value.data.messages[0]))?.status;
        if (status !== "SUCCESS") {
            return yield* failDelivery(`Something gone wrong. Api returned ${String(status)}.`);
        }
        return "Sent Successfully.";
    })
);
