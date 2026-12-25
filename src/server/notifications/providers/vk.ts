import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { failWith, failWithNumber } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    vkAccessToken: anySetting,
    vkApiVersion: anySetting,
    vkPeerId: anySetting,
    vkDontParseLinks: anySetting,
});

const isAnswer = Schema.is(Schema.Struct({ error: anySetting, response: anySetting }));
const isError = Schema.is(Schema.Struct({ error_code: Schema.Unknown }));

export default defineProvider(
    "VK",
    Settings,
    Effect.fnUntraced(function* (settings, { text }) {
        const http = yield* OutgoingHttp;
        const { data } = yield* http.post(
            "https://api.vk.ru/method/messages.send",
            new URLSearchParams({
                access_token: String(settings.vkAccessToken),
                v: String(settings.vkApiVersion),
                peer_id: String(settings.vkPeerId),
                message: text,
                dont_parse_links: settings.vkDontParseLinks ? "1" : "0",
                random_id: String(Math.floor(Math.random() * 2_147_483_647)),
            })
        );
        const { error, response } = isAnswer(data) ? data : {};
        if (error) {
            return yield* failWithNumber(
                "VK API returned error ",
                Number(isError(error) ? error.error_code : undefined),
                "",
                error
            );
        }
        if (response === undefined) {
            return yield* failWith("Invalid VK API response");
        }
        return "Sent Successfully.";
    })
);
