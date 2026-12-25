import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { failWith } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, answerOf, defineProvider, textOr } from "@/server/notifications/provider";

const Settings = Schema.Struct({ whapiApiUrl: anySetting, whapiAuthToken: anySetting, whapiRecipient: anySetting });

const isRefused = Schema.is(Schema.Struct({ sent: Schema.Literal(false) }));

export default defineProvider(
    "whapi",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        const address = yield* textOr(settings.whapiApiUrl, "https://gate.whapi.cloud/");
        const response = yield* http.post(
            `${address.replace(/([^/])\/+$/, "$1")}/messages/text`,
            { to: settings.whapiRecipient, body: text },
            {
                headers: {
                    Accept: "application/json",
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${String(settings.whapiAuthToken)}`,
                },
            }
        );
        const answer = answerOf(response);
        if (isRefused(answer)) {
            return yield* failWith("Whapi did not send the message", answer);
        }
        return "Sent Successfully.";
    })
);
