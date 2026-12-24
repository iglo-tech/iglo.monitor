import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DOWN, UP } from "@/constants";
import { addressOf } from "@/server/notifications/message";
import type { HeartbeatDetails } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ googleSheetsWebhookUrl: anySetting });

function statusOf(heartbeat: HeartbeatDetails | null) {
    if (!heartbeat) {
        return "N/A";
    }
    if (heartbeat.status === DOWN) {
        return "DOWN";
    }
    return heartbeat.status === UP ? "UP" : "UNKNOWN";
}

export default defineProvider(
    "GoogleSheets",
    Settings,
    Effect.fnUntraced(function* ({ googleSheetsWebhookUrl }, { text, monitor, heartbeat }) {
        const http = yield* OutgoingHttp;
        const statusCode = heartbeat && "statusCode" in heartbeat ? heartbeat.statusCode : undefined;
        yield* http.post(
            googleSheetsWebhookUrl,
            {
                timestamp: new Date().toISOString(),
                status: statusOf(heartbeat),
                monitorName: monitor?.name || "N/A",
                monitorUrl: addressOf(monitor) || "N/A",
                message: text,
                responseTime: heartbeat?.ping || "N/A",
                statusCode: statusCode || "N/A",
            },
            { headers: { "Content-Type": "application/json" } }
        );
        return "Sent Successfully.";
    })
);
