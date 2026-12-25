import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { version } from "@/package-meta";
import { DOWN, UP } from "@/constants";
import { failWithNumber } from "@/server/notifications/delivery-failed";
import type { HeartbeatDetails } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ halowebhookurl: anySetting, haloUsername: anySetting, haloPassword: anySetting });

function statusOf(heartbeat: HeartbeatDetails | null) {
    switch (heartbeat?.status) {
        case UP:
            return "UP";
        case DOWN:
            return "DOWN";
        default:
            return "UNKNOWN";
    }
}

export default defineProvider(
    "HaloPSA",
    Settings,
    Effect.fnUntraced(function* (settings, { text, monitor, heartbeat }) {
        const http = yield* OutgoingHttp;
        const hasLogin = Boolean(settings.haloUsername && settings.haloPassword);
        const login = `${String(settings.haloUsername)}:${String(settings.haloPassword)}`;
        const { status } = yield* http.post(
            settings.halowebhookurl,
            {
                title: "iglo.monitor Alert",
                status: statusOf(heartbeat),
                monitor: monitor?.name || "No Monitor",
                monitor_id: monitor?.id || null,
                message: text,
                timestamp: new Date().toISOString(),
                iglo_monitor_version: version,
            },
            {
                headers: {
                    "Content-Type": "application/json",
                    ...(hasLogin && { Authorization: `Basic ${Buffer.from(login).toString("base64")}` }),
                },
            }
        );
        if (![200, 201, 204].includes(status)) {
            return yield* failWithNumber(
                "Received unexpected status code ",
                status,
                " from notification provider HaloPSA"
            );
        }
        return "Sent successfully.";
    })
);
