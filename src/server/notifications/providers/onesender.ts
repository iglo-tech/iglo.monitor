import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    onesenderURL: anySetting,
    onesenderToken: anySetting,
    onesenderReceiver: anySetting,
    onesenderTypeReceiver: anySetting,
});

export default defineProvider(
    "Onesender",
    Settings,
    Effect.fnUntraced(function* (settings, { text, monitor, heartbeat }) {
        const http = yield* OutgoingHttp;
        const isPrivate = settings.onesenderTypeReceiver === "private";
        yield* http.post(
            settings.onesenderURL,
            {
                heartbeat,
                monitor,
                msg: text,
                to: `${String(settings.onesenderReceiver)}@${isPrivate ? "s.whatsapp.net" : "g.us"}`,
                type: "text",
                recipient_type: isPrivate ? "individual" : "group",
                text: { body: text },
            },
            { headers: { Authorization: `Bearer ${String(settings.onesenderToken)}` } }
        );
        return "Sent Successfully.";
    })
);
