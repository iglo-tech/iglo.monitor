import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { UP } from "@/constants";
import { failWith } from "@/server/notifications/delivery-failed";
import { incidentIdOf, linkTo, targetOf } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, answerOf, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    splunkRestURL: anySetting,
    splunkSeverity: anySetting,
    splunkAutoResolve: anySetting,
    pagerdutyIntegrationKey: anySetting,
});

const isRefused = Schema.is(Schema.Struct({ result: Schema.Literal("failure") }));

/** The service takes 1024 characters. The cut must not leave half of an emoji. */
const displayNameOf = (text: string) => text.slice(0, 1024).replace(/[\uD800-\uDBFF]$/, "");

export default defineProvider(
    "Splunk",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const { text, monitor, heartbeat } = message;
        const http = yield* OutgoingHttp;
        const isUp = heartbeat?.status === UP;
        if (isUp && settings.splunkAutoResolve === "0") {
            return "No action required";
        }
        const link = yield* linkTo(monitor);
        const title = heartbeat ? `iglo.monitor Monitor ${isUp ? "✅ Up" : "🔴 Down"}` : "iglo.monitor Alert";
        const target = monitor ? targetOf(monitor) : "iglo.monitor Test Button";
        const response = yield* http.post(
            settings.splunkRestURL,
            {
                message_type: isUp ? settings.splunkAutoResolve : settings.splunkSeverity,
                state_message: `[${title}] [${target}] ${heartbeat ? heartbeat.msg : text}`,
                // The message above has the whole text.
                entity_display_name: displayNameOf(`iglo.monitor Alert: ${monitor ? monitor.name : text}`),
                routing_key: settings.pagerdutyIntegrationKey,
                entity_id: incidentIdOf(message),
                // An annotation with a URL and the title "Monitor".
                ...(link !== undefined && { "vo_annotate.u.Monitor": link }),
            },
            { headers: { "Content-Type": "application/json" } }
        );
        const answer = answerOf(response);
        if (isRefused(answer)) {
            return yield* failWith("Splunk On-Call did not accept the message", answer);
        }
        return "Sent Successfully.";
    })
);
