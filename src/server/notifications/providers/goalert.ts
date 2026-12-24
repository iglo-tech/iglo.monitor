import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { UP } from "@/constants";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ goAlertBaseURL: anySetting, goAlertToken: anySetting });

export default defineProvider(
    "GoAlert",
    Settings,
    Effect.fnUntraced(function* (settings, { text, monitor, heartbeat }) {
        const http = yield* OutgoingHttp;
        const data = new URLSearchParams({ summary: text });
        if (heartbeat) {
            data.set("dedup", `iglo.monitor-${String(monitor?.id)}`);
        }
        if (heartbeat?.status === UP) {
            data.set("action", "close");
        }
        yield* http.post(
            `${String(settings.goAlertBaseURL)}/api/v2/generic/incoming?token=${String(settings.goAlertToken)}`,
            data
        );
        return "Sent Successfully.";
    })
);
