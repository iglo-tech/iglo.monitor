import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DOWN, UP } from "@/constants";
import type { Message } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ lineChannelAccessToken: anySetting, lineUserID: anySetting });

const titles = new Map([
    [DOWN, "[🔴 Down]"],
    [UP, "[✅ Up]"],
]);

/** A heartbeat that is neither down nor up has no message. */
function textOf({ monitor, heartbeat }: Message) {
    if (!heartbeat) {
        return "Test Successful!";
    }
    const title = titles.get(heartbeat.status);
    return (
        title &&
        `iglo.monitor Alert: ${title}\nName: ${monitor?.name} \n${heartbeat.msg}\nTime (${heartbeat.timezone}): ${heartbeat.localDateTime}`
    );
}

export default defineProvider(
    "line",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        const text = textOf(message);
        if (text) {
            yield* http.post(
                "https://api.line.me/v2/bot/message/push",
                { to: settings.lineUserID, messages: [{ type: "text", text }] },
                {
                    headers: {
                        "Content-Type": "application/json",
                        Authorization: `Bearer ${String(settings.lineChannelAccessToken)}`,
                    },
                }
            );
        }
        return "Sent Successfully.";
    })
);
