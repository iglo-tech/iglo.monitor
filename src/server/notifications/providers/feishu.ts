import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { DOWN, UP } from "@/constants";
import { failWith } from "@/server/notifications/delivery-failed";
import type { Message } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, answerOf, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ feishuWebHookUrl: anySetting });

const readAnswer = Schema.decodeUnknownOption(Schema.Struct({ code: Schema.Number, msg: Schema.String }));

const headers = new Map([
    [DOWN, { title: "[Down]", template: "red" }],
    [UP, { title: "[UP]", template: "green" }],
]);

/** A heartbeat that is neither down nor up has no message. */
function bodyOf({ text, monitor, heartbeat }: Message) {
    if (!heartbeat) {
        return { msg_type: "text", content: { text } };
    }
    const header = headers.get(heartbeat.status);
    const ping = heartbeat.ping === null || heartbeat.ping === undefined ? "N/A" : `${heartbeat.ping} ms`;
    const content = [
        `**Message**: ${heartbeat.msg}`,
        `**Ping**: ${ping}`,
        `**Time (${heartbeat.timezone})**: ${heartbeat.localDateTime}`,
    ].join("\n");
    return (
        header && {
            msg_type: "interactive",
            card: {
                config: { update_multi: false, wide_screen_mode: true },
                header: {
                    title: { tag: "plain_text", content: `iglo.monitor Alert: ${header.title} ${monitor?.name}` },
                    template: header.template,
                },
                elements: [{ tag: "div", text: { tag: "lark_md", content } }],
            },
        }
    );
}

export default defineProvider(
    "Feishu",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        const body = bodyOf(message);
        if (!body) {
            return "No action required";
        }
        const response = yield* http.post(settings.feishuWebHookUrl, body);
        const answer = answerOf(response);
        if (Option.getOrUndefined(readAnswer(answer))?.code) {
            return yield* failWith("Feishu did not accept the message", answer);
        }
        return "Sent Successfully.";
    })
);
