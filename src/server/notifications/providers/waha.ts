import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    wahaApiUrl: Schema.String,
    wahaApiKey: anySetting,
    wahaSession: anySetting,
    wahaChatId: anySetting,
});

export default defineProvider(
    "waha",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        yield* http.post(
            `${settings.wahaApiUrl.replace(/([^/])\/+$/, "$1")}/api/sendText`,
            { session: settings.wahaSession, chatId: settings.wahaChatId, text },
            {
                headers: {
                    Accept: "application/json",
                    "Content-Type": "application/json",
                    "X-Api-Key": String(settings.wahaApiKey),
                },
            }
        );
        return "Sent Successfully.";
    })
);
