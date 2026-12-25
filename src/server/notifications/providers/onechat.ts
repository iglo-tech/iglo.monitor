import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DOWN, UP } from "@/constants";
import type { Message } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ accessToken: anySetting, recieverId: anySetting, botId: anySetting });

const titles = new Map([
    [DOWN, "[🔴 Down]"],
    [UP, "[🟢 Up]"],
]);

/** A heartbeat that is neither down nor up has no message. */
function textOf({ monitor, heartbeat }: Message) {
    if (!heartbeat) {
        return "Test Successful!";
    }
    const title = titles.get(heartbeat.status);
    return (
        title &&
        `iglo.monitor Alert:\n${title}\nName: ${monitor?.name}\n${heartbeat.msg}\nTime (${heartbeat.timezone}): ${heartbeat.localDateTime}`
    );
}

export default defineProvider(
    "OneChat",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        const text = textOf(message);
        if (text) {
            yield* http.post(
                "https://chat-api.one.th/message/api/v1/push_message",
                { to: settings.recieverId, bot_id: settings.botId, type: "text", message: text },
                {
                    headers: {
                        "Content-Type": "application/json",
                        Authorization: `Bearer ${String(settings.accessToken)}`,
                    },
                }
            );
        }
        return "Sent Successfully.";
    })
);
