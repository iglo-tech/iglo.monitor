import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DOWN, UP } from "@/constants";
import type { Message } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    opsgenieApiKey: anySetting,
    opsgeniePriority: anySetting,
    opsgenieRegion: anySetting,
});

const source = "iglo.monitor";

function alertOf({ text, monitor, heartbeat }: Message, priority: unknown) {
    return heartbeat
        ? {
              message: `iglo.monitor Alert: ${monitor?.name}`,
              alias: monitor?.name,
              description: text,
              source,
              priority: `P${String(priority || 3)}`,
          }
        : { message: text, alias: "iglo-monitor-notification-test", source, priority: "P5" };
}

export default defineProvider(
    "Opsgenie",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        const { monitor, heartbeat } = message;
        const alerts = `https://api.${settings.opsgenieRegion === "eu" ? "eu." : ""}opsgenie.com/v2/alerts`;
        const options = {
            headers: {
                "Content-Type": "application/json",
                Authorization: `GenieKey ${String(settings.opsgenieApiKey)}`,
            },
        };
        if (heartbeat?.status === UP) {
            const alias = encodeURIComponent(String(monitor?.name));
            yield* http.post(`${alerts}/${alias}/close?identifierType=alias`, { source }, options);
        } else if (!heartbeat || heartbeat.status === DOWN) {
            yield* http.post(alerts, alertOf(message, settings.opsgeniePriority), options);
        }
        return "Sent Successfully.";
    })
);
