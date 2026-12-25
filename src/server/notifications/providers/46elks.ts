import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Settings = Schema.Struct({
    elksUsername: anySetting,
    elksAuthToken: anySetting,
    elksFromNumber: anySetting,
    elksToNumber: anySetting,
});

export default defineProvider(
    "Elks",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        const login = `${String(settings.elksUsername)}:${String(settings.elksAuthToken)}`;
        const body = new URLSearchParams({
            from: String(settings.elksFromNumber),
            to: String(settings.elksToNumber),
            message: text,
        });
        yield* http.post("https://api.46elks.com/a1/sms", body, {
            headers: { Authorization: `Basic ${Buffer.from(login).toString("base64")}` },
        });
        return "Sent Successfully.";
    })
);
