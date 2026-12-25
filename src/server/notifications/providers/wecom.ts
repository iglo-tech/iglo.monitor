import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DOWN, UP } from "@/constants";
import type { Message } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider, textSetting } from "@/server/notifications/provider";

const Settings = Schema.Struct({ weComBotKey: anySetting, weComMentionedMobileList: textSetting });

const titles = new Map([
    [UP, "iglo.monitor Monitor Up"],
    [DOWN, "iglo.monitor Monitor Down"],
]);

const titleOf = ({ heartbeat }: Message) => (heartbeat && titles.get(heartbeat.status)) ?? "iglo.monitor Message";

export default defineProvider(
    "WeCom",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        const mobiles = (settings.weComMentionedMobileList ?? "")
            .split(",")
            .map((mobile) => mobile.trim())
            .filter(Boolean);
        yield* http.post(
            `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${String(settings.weComBotKey)}`,
            {
                msgtype: "text",
                text: {
                    content: `${titleOf(message)}\n${message.text}`,
                    ...(mobiles.length > 0 && { mentioned_mobile_list: mobiles }),
                },
            },
            { headers: { "Content-Type": "application/json" } }
        );
        return "Sent Successfully.";
    })
);
