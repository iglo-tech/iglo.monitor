import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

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

export default defineProvider(
    "gorush",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        yield* http.post(`${String(settings.gorushServerURL)}/api/push`, {
            notifications: [
                {
                    tokens: [settings.gorushDeviceToken],
                    platform: PLATFORMS.get(String(settings.gorushPlatform)),
                    message: text,
                    title: settings.gorushTitle,
                    priority: settings.gorushPriority,
                    retry: Number.parseInt(String(settings.gorushRetry), 10) || 0,
                    topic: settings.gorushTopic,
                },
            ],
        });
        return "Sent Successfully.";
    })
);
