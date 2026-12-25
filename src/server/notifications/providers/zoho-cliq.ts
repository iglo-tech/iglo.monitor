import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DOWN, UP } from "@/constants";
import { addressOf } from "@/server/notifications/message";
import type { Message } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ webhookUrl: anySetting });

function statusLine(status: number, name: string | undefined) {
    if (status === DOWN) {
        return `🔴 [${name}] went down\n`;
    }
    return status === UP ? `### ✅ [${name}] is back online\n` : "Notification\n";
}

function linesOf({ text, monitor, heartbeat }: Message) {
    if (!heartbeat) {
        return ["Notification\n", `*Description:* ${text}`];
    }
    const address = addressOf(monitor);
    return [
        statusLine(heartbeat.status, monitor?.name),
        `*Description:* ${heartbeat.msg}`,
        ...(address && address !== "https://" ? [`*URL:* ${address}`] : []),
    ];
}

export default defineProvider(
    "ZohoCliq",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        yield* http.post(settings.webhookUrl, { text: linesOf(message).join("\n") });
        return "Sent Successfully.";
    })
);
