import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ webhookURL: Schema.String, webhookAPIKey: anySetting });

export default defineProvider(
    "Keep",
    Settings,
    Effect.fnUntraced(function* ({ webhookURL, webhookAPIKey }, { text, monitor, heartbeat }) {
        const http = yield* OutgoingHttp;
        yield* http.post(
            `${webhookURL.replace(/\/$/, "")}/alerts/event/uptimekuma`,
            { heartbeat, monitor, msg: text },
            { headers: { "x-api-key": String(webhookAPIKey), "content-type": "application/json" } }
        );
        return "Sent Successfully.";
    })
);
