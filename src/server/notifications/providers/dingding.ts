import { createHmac } from "node:crypto";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { DOWN, UP } from "@/constants";
import { failWith } from "@/server/notifications/delivery-failed";
import type { Message } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider, failWrongType } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    webHookUrl: anySetting,
    secretKey: Schema.String,
    mentioning: anySetting,
    mobileList: anySetting,
    userList: anySetting,
});

const readAnswer = Schema.decodeUnknownOption(Schema.Struct({ errmsg: Schema.Literal("ok") }));

const statusNames = new Map([
    [DOWN, "DOWN"],
    [UP, "UP"],
]);

/** The people in a stored list, which can also be a text. Nothing else is a list. */
function peopleOf(list: unknown): Array<string> | undefined {
    if (!list) {
        return [];
    }
    return typeof list === "string" || Array.isArray(list) ? Array.from(list, String) : undefined;
}

function contentOf({ text, monitor, heartbeat }: Message, mentions: string) {
    if (!heartbeat) {
        return { msgtype: "text", text: { content: `${text}${mentions}` } };
    }
    const title = `[${statusNames.get(heartbeat.status) ?? heartbeat.status}] ${monitor?.name}`;
    return {
        msgtype: "markdown",
        markdown: {
            title,
            text: `## ${title} \n> ${heartbeat.msg}\n> Time (${heartbeat.timezone}): ${heartbeat.localDateTime}${mentions}`,
        },
    };
}

export default defineProvider(
    "DingDing",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        const mobiles = settings.mentioning === "specify-mobiles" ? settings.mobileList : [];
        const users = settings.mentioning === "specify-users" ? settings.userList : [];
        const mobileNames = peopleOf(mobiles);
        const userNames = peopleOf(users);
        if (!mobileNames || !userNames) {
            return yield* failWrongType();
        }
        const people = [...mobileNames, ...userNames];
        const mentions = people.length > 0 ? `\n${people.map((person) => `@${person}`).join(" ")}` : "";
        const body = {
            ...contentOf(message, mentions),
            at: { isAtAll: settings.mentioning === "everyone", atUserIds: users, atMobiles: mobiles },
        };
        const timestamp = Date.now();
        const sign = createHmac("sha256", Buffer.from(settings.secretKey, "utf8"))
            .update(Buffer.from(`${timestamp}\n${settings.secretKey}`, "utf8"))
            .digest("base64");
        const { data } = yield* http.post(
            `${String(settings.webHookUrl)}&timestamp=${timestamp}&sign=${encodeURIComponent(sign)}`,
            JSON.stringify(body),
            { headers: { "Content-Type": "application/json" } }
        );
        if (Option.isNone(readAnswer(data))) {
            return yield* failWith("DingDing reported an error", data);
        }
        return "Sent Successfully.";
    })
);
