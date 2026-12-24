import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    gotifyserverurl: Schema.String,
    gotifyapplicationToken: anySetting,
    gotifyPriority: anySetting,
});

export default defineProvider(
    "gotify",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        const server = settings.gotifyserverurl.replace(/\/$/, "");
        yield* http.post(`${server}/message?token=${String(settings.gotifyapplicationToken)}`, {
            message: text,
            priority: settings.gotifyPriority || 8,
            title: "iglo.monitor",
        });
        return "Sent Successfully.";
    })
);
