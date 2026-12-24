import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DOWN } from "@/constants";
import { addressOf } from "@/server/notifications/message";
import type { Message, MonitorDetails } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ squadcastWebhookURL: anySetting });

/** A tag of the monitor wins over an earlier one with its name, also over `AlertAddress`. */
function tagsOf(monitor: MonitorDetails | null) {
    const tags = { AlertAddress: addressOf(monitor) };
    for (const tag of monitor?.tags ?? []) {
        const color = "color" in tag ? tag.color : undefined;
        Object.assign(tags, { [tag.name]: { value: tag.value, color: color ?? undefined } });
    }
    return tags;
}

function payloadOf({ text, monitor, heartbeat }: Message) {
    if (!heartbeat) {
        return { message: text, description: "", tags: {}, heartbeat, source: "iglo-monitor" };
    }
    const isDown = heartbeat.status === DOWN;
    return {
        message: `${monitor?.name} is ${isDown ? "DOWN" : "UP"}`,
        description: heartbeat.msg,
        tags: tagsOf(monitor),
        heartbeat,
        source: "iglo-monitor",
        event_id: "monitorID" in heartbeat ? heartbeat.monitorID : undefined,
        status: isDown ? "trigger" : "resolve",
    };
}

export default defineProvider(
    "squadcast",
    Settings,
    Effect.fnUntraced(function* ({ squadcastWebhookURL }, message) {
        const http = yield* OutgoingHttp;
        yield* http.post(squadcastWebhookURL, payloadOf(message));
        return "Sent Successfully.";
    })
);
