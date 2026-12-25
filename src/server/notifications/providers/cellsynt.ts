import { failWith } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const Settings = Schema.Struct({
    cellsyntLogin: anySetting,
    cellsyntPassword: anySetting,
    cellsyntDestination: anySetting,
    cellsyntOriginatortype: anySetting,
    cellsyntOriginator: anySetting,
    cellsyntAllowLongSMS: anySetting,
});

export default defineProvider(
    "Cellsynt",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        const { data } = yield* http.post("https://se-1.cellsynt.net/sms.php", null, {
            params: {
                username: settings.cellsyntLogin,
                password: settings.cellsyntPassword,
                destination: settings.cellsyntDestination,
                text: text.replaceAll(/\P{ASCII}/gu, ""),
                originatortype: settings.cellsyntOriginatortype,
                originator: settings.cellsyntOriginator,
                allowconcat: settings.cellsyntAllowLongSMS ? 6 : 1,
            },
        });
        if (typeof data === "string" && data.startsWith("OK:")) {
            return "Sent Successfully.";
        }
        const answer = String(data ?? "");
        return yield* answer.includes("Error:")
            ? failWith("Cellsynt reported an error", answer)
            : failWith("Cellsynt did not confirm the message", answer);
    })
);
