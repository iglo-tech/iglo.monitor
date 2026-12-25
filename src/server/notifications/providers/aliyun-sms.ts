import { createHmac } from "node:crypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Random from "effect/Random";
import * as Schema from "effect/Schema";
import { DOWN, UP } from "@/constants";
import { failWith } from "@/server/notifications/delivery-failed";
import type { Message } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    phonenumber: anySetting,
    templateCode: anySetting,
    signName: anySetting,
    accessKeyId: anySetting,
    secretAccessKey: anySetting,
    optionalParameters: anySetting,
});

const hasCode = Schema.is(Schema.Struct({ Code: Schema.NonEmptyString, Message: Schema.optional(Schema.Unknown) }));

/** Everything but A-Z, a-z, 0-9, "-", ".", "_" and "~", see https://help.aliyun.com/document_detail/315526.html */
const encode = (text: string) =>
    encodeURIComponent(text).replaceAll(
        /[!*'()]/g,
        (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
    );

function sign(parameters: Array<[string, unknown]>, secret: unknown) {
    const query = [...parameters]
        .sort(([first], [second]) => (first < second ? -1 : 1))
        .map(([name, value]) => `${encode(name)}=${encode(String(value))}`)
        .join("&");
    return createHmac("sha1", `${String(secret)}&`)
        .update(`POST&${encodeURIComponent("/")}&${encodeURIComponent(query)}`)
        .digest("base64");
}

/** The service refuses a message with an address. */
const withoutAddresses = (text: string) =>
    text
        .replaceAll(/(?:https?|ftp|ws|wss):\/\/[^\s]+/gi, "[URL]")
        .replaceAll(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d+)?\b/g, "[IP]")
        .replaceAll(/\[?(?:[0-9a-fA-F]{1,4}:){7}[0-9a-fA-F]{1,4}\]?(?::\d+)?/g, "[IP]")
        .replaceAll(/\b(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?\.)+[a-zA-Z]{2,}(?::\d+)?\b/g, "[Domain]");

function statusOf(status: number) {
    switch (status) {
        case DOWN:
            return "DOWN";
        case UP:
            return "UP";
        default:
            return status;
    }
}

function templateValues({ text, monitor, heartbeat }: Message, hasText: boolean) {
    const isAlert = monitor && heartbeat;
    const message = isAlert ? heartbeat.msg : text;
    return JSON.stringify({
        name: isAlert ? monitor.name : "",
        time: isAlert ? heartbeat.localDateTime : "",
        status: isAlert ? statusOf(heartbeat.status) : "",
        msg: hasText ? message && withoutAddresses(message) : undefined,
    });
}

export default defineProvider(
    "AliyunSMS",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        const parameters = Object.entries({
            PhoneNumbers: settings.phonenumber,
            TemplateCode: settings.templateCode,
            SignName: settings.signName,
            TemplateParam: templateValues(message, Boolean(settings.optionalParameters)),
            AccessKeyId: settings.accessKeyId,
            Format: "JSON",
            SignatureMethod: "HMAC-SHA1",
            SignatureVersion: "1.0",
            SignatureNonce: String(yield* Random.next),
            Timestamp: DateTime.formatIso(yield* DateTime.now),
            Action: "SendSms",
            Version: "2017-05-25",
        });
        const body = new URLSearchParams();
        for (const [name, value] of parameters) {
            if (value !== undefined && value !== null) {
                body.append(name, String(value));
            }
        }
        body.append("Signature", sign(parameters, settings.secretAccessKey));
        const { data } = yield* http.post("https://dysmsapi.aliyuncs.com/", body.toString(), {
            headers: { "Content-Type": "application/x-www-form-urlencoded" },
        });
        if (!hasCode(data)) {
            return yield* failWith("Aliyun's answer has no result code", data);
        }
        const { Code: code, Message: reason } = data;
        if (code !== "OK") {
            const message = typeof reason === "string" ? `${code} ${reason}` : code;
            return yield* failWith("Aliyun reported an error", { message });
        }
        return "Sent Successfully.";
    })
);
