import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DOWN, UP } from "@/constants";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    alertaApiEndpoint: anySetting,
    alertaApiKey: anySetting,
    alertaEnvironment: anySetting,
    alertaAlertState: anySetting,
    alertaRecoverState: anySetting,
});

export default defineProvider(
    "alerta",
    Settings,
    Effect.fnUntraced(function* (settings, { text, monitor, heartbeat }) {
        const http = yield* OutgoingHttp;
        const options = {
            headers: {
                "Content-Type": "application/json;charset=UTF-8",
                Authorization: `Key ${String(settings.alertaApiKey)}`,
            },
        };
        const data = {
            environment: settings.alertaEnvironment,
            severity: "critical",
            // It replaces the two events below, so an alert is sent with an empty list.
            correlate: [],
            service: ["iglo.monitor"],
            value: "Timeout",
            tags: ["iglo-monitor"],
            attributes: {},
            origin: "iglo-monitor",
            type: "exceptionAlert",
        };

        if (!heartbeat) {
            const postData = Object.assign(
                { event: "msg", text, group: "iglo-monitor-msg", resource: "Message" },
                data
            );
            yield* http.post(settings.alertaApiEndpoint, postData, options);
        } else if (heartbeat.status === DOWN || heartbeat.status === UP) {
            const isDown = heartbeat.status === DOWN;
            const alert = Object.assign(
                {
                    correlate: ["service_up", "service_down"],
                    event: monitor?.type,
                    group: `iglo-monitor-${monitor?.type}`,
                    resource: monitor?.name,
                },
                data
            );
            yield* http.post(
                settings.alertaApiEndpoint,
                Object.assign(alert, {
                    severity: isDown ? settings.alertaAlertState : settings.alertaRecoverState,
                    text: `Service ${monitor?.type} is ${isDown ? "down" : "up"}.`,
                }),
                options
            );
        }
        return "Sent Successfully.";
    })
);
