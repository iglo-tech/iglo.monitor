import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DOWN, UP } from "@/constants";
import { addressOf } from "@/server/notifications/message";
import type { Message } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ webhookURL: anySetting });

function alertFields({ text, monitor, heartbeat }: Message) {
    if (!heartbeat) {
        return { title: "iglo.monitor Alert", message: text };
    }
    const id = `iglo.monitor-${String(monitor?.id)}`;
    if (heartbeat.status === UP) {
        return { title: "iglo.monitor Monitor ✅ Up", "X-S4-ExternalID": id, "X-S4-Status": "resolved" };
    }
    if (heartbeat.status === DOWN) {
        return { title: "iglo.monitor Monitor 🔴 Down", "X-S4-ExternalID": id, "X-S4-Status": "new" };
    }
    return {};
}

export default defineProvider(
    "SIGNL4",
    Settings,
    Effect.fnUntraced(function* ({ webhookURL }, message) {
        const http = yield* OutgoingHttp;
        const { text, monitor, heartbeat } = message;
        yield* http.post(
            webhookURL,
            {
                heartbeat,
                monitor,
                msg: text,
                "X-S4-SourceSystem": "iglo.monitor",
                monitorUrl: addressOf(monitor),
                ...alertFields(message),
            },
            { headers: { "Content-Type": "application/json" } }
        );
        return "Sent Successfully.";
    })
);
