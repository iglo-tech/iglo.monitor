import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { UP } from "@/constants";
import { failDelivery, failWith } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider, failWrongType } from "@/server/notifications/provider";

const Settings = Schema.Struct({ pushdeerServer: anySetting, pushdeerKey: anySetting });

const isRefusal = Schema.is(Schema.Struct({ error: Schema.Unknown }));
/** It has an answer for each device, usually as JSON. Only the first one counts. */
const isAnswer = Schema.is(Schema.Struct({ content: Schema.Struct({ result: Schema.Array(Schema.Unknown) }) }));
const parseDelivered = Schema.decodeUnknownOption(
    Schema.fromJsonString(Schema.Struct({ success: Schema.Literal("ok") }))
);

export default defineProvider(
    "PushDeer",
    Settings,
    Effect.fnUntraced(function* (settings, { text, monitor, heartbeat }) {
        const http = yield* OutgoingHttp;
        const server = settings.pushdeerServer || "https://api2.pushdeer.com";
        if (typeof server !== "string") {
            return yield* failWrongType();
        }
        const status = heartbeat?.status === UP ? "up" : "down";
        const { data } = yield* http.post(`${server.trim().replace(/([^/])\/+$/, "$1")}/message/push`, {
            pushkey: settings.pushdeerKey,
            text: monitor && heartbeat ? `## iglo.monitor: ${monitor.name} ${status}` : "## iglo.monitor Message",
            desp: text.replaceAll("\n", "\n\n"),
            type: "markdown",
        });
        if (isRefusal(data)) {
            return yield* failDelivery(data.error);
        }
        if (!isAnswer(data)) {
            return yield* failWith("PushDeer did not confirm the message", data);
        }
        const [result] = data.content.result;
        if (result === undefined) {
            return yield* failWith("Invalid PushDeer key");
        }
        if (Option.isNone(parseDelivered(result))) {
            return yield* failWith("Unknown error");
        }
        return "Sent Successfully.";
    })
);
