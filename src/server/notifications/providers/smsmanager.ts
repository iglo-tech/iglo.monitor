import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Settings = Schema.Struct({
    smsmanagerApiKey: anySetting,
    numbers: anySetting,
    messageType: anySetting,
});

export default defineProvider(
    "SMSManager",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        yield* http.get("https://http-api.smsmanager.cz/Send", {
            params: {
                apikey: settings.smsmanagerApiKey,
                message: text.replaceAll(/\P{ASCII}/gu, ""),
                number: settings.numbers,
                gateway: settings.messageType,
            },
        });
        return "Sent Successfully.";
    })
);
