import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DOWN, UP } from "@/constants";
import { failWith } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ GrafanaOncallURL: anySetting });

export default defineProvider(
    "GrafanaOncall",
    Settings,
    Effect.fnUntraced(function* ({ GrafanaOncallURL }, { text, monitor, heartbeat }) {
        if (!GrafanaOncallURL) {
            return yield* failWith("GrafanaOncallURL cannot be empty");
        }
        const http = yield* OutgoingHttp;
        if (!heartbeat) {
            yield* http.post(GrafanaOncallURL, { title: "General notification", message: text, state: "alerting" });
        } else if (heartbeat.status === DOWN) {
            yield* http.post(GrafanaOncallURL, {
                title: `${monitor?.name} is down`,
                message: heartbeat.msg,
                state: "alerting",
            });
        } else if (heartbeat.status === UP) {
            yield* http.post(GrafanaOncallURL, {
                title: `${monitor?.name} is up`,
                message: heartbeat.msg,
                state: "ok",
            });
        }
        return "Sent Successfully.";
    })
);
