import { failWith } from "@/server/notifications/delivery-failed";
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
        const { data } = yield* http.get("https://http-api.smsmanager.cz/Send", {
            params: {
                apikey: settings.smsmanagerApiKey,
                message: text.replaceAll(/\P{ASCII}/gu, ""),
                number: settings.numbers,
                gateway: settings.messageType,
            },
        });
        // One line for each recipient, with status 200 also for a refusal.
        if (typeof data === "string" && /^ERROR\|/m.test(data)) {
            return yield* failWith("SMSManager did not accept the message", data);
        }
        return "Sent Successfully.";
    })
);
