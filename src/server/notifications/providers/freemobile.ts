import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Settings = Schema.Struct({
    freemobileUser: anySetting,
    freemobilePass: anySetting,
});

export default defineProvider(
    "FreeMobile",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        // Free Mobile does not show the red circle.
        const message = encodeURIComponent(text.replace("🔴", "⛔️"));
        yield* http.post(`https://smsapi.free-mobile.fr/sendmsg?msg=${message}`, {
            user: settings.freemobileUser,
            pass: settings.freemobilePass,
        });
        return "Sent Successfully.";
    })
);
