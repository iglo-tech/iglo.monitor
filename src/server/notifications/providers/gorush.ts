import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { failWith } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { answerOf, anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    gorushServerURL: anySetting,
    gorushDeviceToken: anySetting,
    gorushPlatform: anySetting,
    gorushTitle: anySetting,
    gorushPriority: anySetting,
    gorushRetry: anySetting,
    gorushTopic: anySetting,
});

const PLATFORMS = new Map([
    ["ios", 1],
    ["android", 2],
    ["huawei", 3],
]);

/** For a platform that is turned off in Gorush. */
const isIgnored = Schema.is(Schema.Struct({ counts: Schema.Literal(0) }));
/** If Gorush waits for the push service, or its queue is full. It lists only failures. */
const isFailed = Schema.is(Schema.Struct({ logs: Schema.NonEmptyArray(Schema.Struct({ error: Schema.String })) }));

export default defineProvider(
    "gorush",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        const response = yield* http.post(`${String(settings.gorushServerURL)}/api/push`, {
            notifications: [
                {
                    tokens: [settings.gorushDeviceToken],
                    platform: PLATFORMS.get(String(settings.gorushPlatform)),
                    message: text,
                    title: settings.gorushTitle,
                    priority: settings.gorushPriority,
                    // Without a radix: a stored value can be hexadecimal.
                    retry: Number.parseInt(String(settings.gorushRetry)) || 0,
                    topic: settings.gorushTopic,
                },
            ],
        });
        const answer = answerOf(response);
        if (isIgnored(answer)) {
            return yield* failWith("Gorush sent the message to no device. Check its platforms.");
        }
        if (isFailed(answer)) {
            return yield* failWith("Gorush could not send the message", answer.logs[0].error);
        }
        return "Sent Successfully.";
    })
);
