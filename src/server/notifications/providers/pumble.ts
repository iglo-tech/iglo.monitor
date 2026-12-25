import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { UP } from "@/constants";
import type { Message } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ webhookURL: anySetting });

const GREEN = "#5BDD8B";
const RED = "#DC3645";

function attachmentOf({ text, monitor, heartbeat }: Message) {
    if (!monitor || !heartbeat) {
        return { title: "iglo.monitor Alert", text, color: GREEN };
    }
    const isUp = heartbeat.status === UP;
    return { title: `${monitor.name} is ${isUp ? "up" : "down"}`, text: heartbeat.msg, color: isUp ? GREEN : RED };
}

export default defineProvider(
    "pumble",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        yield* http.post(settings.webhookURL, { attachments: [attachmentOf(message)] });
        return "Sent Successfully.";
    })
);
