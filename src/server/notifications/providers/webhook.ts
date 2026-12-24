import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { renderTemplate } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider, parseHeaders, textSetting } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    webhookURL: textSetting,
    httpMethod: textSetting,
    webhookContentType: anySetting,
    webhookCustomBody: anySetting,
    webhookAdditionalHeaders: anySetting,
});

export default defineProvider(
    "webhook",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        const { text, monitor, heartbeat } = message;
        const isGet = settings.httpMethod?.toLowerCase() === "get";
        const json = { heartbeat, monitor, msg: text };

        const custom =
            !isGet && settings.webhookContentType === "custom"
                ? yield* renderTemplate(String(settings.webhookCustomBody), message)
                : undefined;
        const additional = settings.webhookAdditionalHeaders
            ? yield* parseHeaders(settings.webhookAdditionalHeaders)
            : [];
        const headers = Object.fromEntries(additional.map(([name, value]) => [name, String(value)]));

        if (isGet) {
            yield* http.get(settings.webhookURL, {
                headers,
                params: {
                    msg: text,
                    ...(heartbeat && { heartbeat: JSON.stringify(heartbeat) }),
                    ...(monitor && { monitor: JSON.stringify(monitor) }),
                },
            });
        } else if (settings.webhookContentType === "form-data") {
            const form = new FormData();
            form.append("data", JSON.stringify(json));
            yield* http.post(settings.webhookURL, form, { headers });
        } else {
            // The HTTP client serializes an object only for its own content type.
            const hasContentType = Object.entries(headers).some(
                ([name, value]) => name.toLowerCase() === "content-type" && value.trim()
            );
            const body = custom ?? (hasContentType ? JSON.stringify(json) : json);
            yield* http.post(settings.webhookURL, body, { headers });
        }
        return "Sent Successfully.";
    })
);
