import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DOWN, UP } from "@/constants";
import type { Message } from "@/server/notifications/message";
import { failWith } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, answerOf, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    jsmEmail: anySetting,
    jsmApiToken: anySetting,
    jsmCloudId: anySetting,
    jsmPriority: anySetting,
});
const isAlert = Schema.is(Schema.Struct({ id: Schema.NonEmptyString }));

const source = "iglo.monitor";
const tags = ["iglo.monitor"];

function alertOf({ text, monitor, heartbeat }: Message, priority: unknown) {
    return heartbeat
        ? {
              message: `iglo.monitor Alert: ${monitor?.name}`,
              alias: monitor?.name,
              description: text,
              source,
              priority: `P${String(priority || 3)}`,
              tags,
          }
        : { message: text, alias: "iglo-monitor-notification-test", source, priority: "P5", tags };
}

export default defineProvider(
    "JiraServiceManagement",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        const { monitor, heartbeat } = message;
        const alerts = `https://api.atlassian.com/jsm/ops/api/${String(settings.jsmCloudId)}/v1/alerts`;
        const login = `${String(settings.jsmEmail)}:${String(settings.jsmApiToken)}`;
        const options = {
            headers: {
                "Content-Type": "application/json",
                Accept: "application/json",
                Authorization: `Basic ${Buffer.from(login).toString("base64")}`,
            },
        };
        if (heartbeat?.status === UP) {
            // An alert can only be closed by its ID.
            const response = yield* http.get(
                `${alerts}/alias?alias=${encodeURIComponent(String(monitor?.name))}`,
                options
            );
            const alert = answerOf(response);
            if (!isAlert(alert)) {
                return yield* failWith("Jira Service Management did not return the alert to close", alert);
            }
            yield* http.post(`${alerts}/${alert.id}/close`, { source }, options);
        } else if (!heartbeat || heartbeat.status === DOWN) {
            yield* http.post(alerts, alertOf(message, settings.jsmPriority), options);
        }
        return "Sent Successfully.";
    })
);
