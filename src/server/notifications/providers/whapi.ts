import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider, textOr } from "@/server/notifications/provider";

const Settings = Schema.Struct({ whapiApiUrl: anySetting, whapiAuthToken: anySetting, whapiRecipient: anySetting });

export default defineProvider(
    "whapi",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        const address = yield* textOr(settings.whapiApiUrl, "https://gate.whapi.cloud/");
        yield* http.post(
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
        return "Sent Successfully.";
    })
);
