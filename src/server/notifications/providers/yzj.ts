import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { DOWN, UP } from "@/constants";
import { failWith } from "@/server/notifications/delivery-failed";
import type { Message } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ yzjWebHookUrl: anySetting, yzjToken: anySetting });

const readAnswer = Schema.decodeUnknownOption(Schema.Struct({ success: Schema.Unknown }));

const symbols = new Map([
    [DOWN, "❌"],
    [UP, "✅"],
]);

function contentOf({ text, monitor, heartbeat }: Message) {
    if (!heartbeat) {
        return text;
    }
    const status = symbols.get(heartbeat.status) ?? heartbeat.status;
    return `${status} ${monitor?.name} \n> ${heartbeat.msg}\n> Time (${heartbeat.timezone}): ${heartbeat.localDateTime}`;
}

export default defineProvider(
    "YZJ",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        // yzjtype=0 is the general robot.
        const url = `${String(settings.yzjWebHookUrl)}?yzjtype=0&yzjtoken=${String(settings.yzjToken)}`;
        const { data } = yield* http.post(
            url,
            { content: contentOf(message) },
            { headers: { "Content-Type": "application/json" } }
        );
        if (!Option.getOrUndefined(readAnswer(data))?.success) {
            return yield* failWith("yzj's server did not respond with the expected result", data);
        }
        return "Sent Successfully.";
    })
);
