import { failWith } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Settings = Schema.Struct({
    egosmsPhoneNumber: anySetting,
    egosmsUsername: anySetting,
    egosmsPassword: anySetting,
    egosmsSender: anySetting,
});

export default defineProvider(
    "egosms",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        const params = new URLSearchParams({
            number: String(settings.egosmsPhoneNumber),
            message: text,
            username: String(settings.egosmsUsername),
            password: String(settings.egosmsPassword),
            sender: String(settings.egosmsSender || "EGOSMS"),
            priority: "0",
        });
        const { data } = yield* http.get(`https://www.egosms.co/api/v1/plain/?${params.toString()}`);
        // Refusals are free text with status 200, so only the text of success counts.
        const answer = typeof data === "string" ? data : JSON.stringify(data);
        if (!/^ok/i.test(answer.trim())) {
            return yield* failWith("EgoSMS did not confirm the message", answer);
        }
        return "Sent Successfully.";
    })
);
