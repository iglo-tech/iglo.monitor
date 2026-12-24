import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { UP } from "@/constants";
import { failDelivery, failWith } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { answerOf, anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    apiVersion: anySetting,
    barkEndpoint: Schema.String,
    barkGroup: anySetting,
    barkSound: anySetting,
});

const ICON = "https://raw.githubusercontent.com/iglo-tech/iglo.monitor/main/public/icon.png";
const GROUP = "iglo.monitor";
const SOUND = "telegraph";

/** Version 1 of the server refuses a message with status 200. */
const isRefusal = Schema.is(Schema.Struct({ code: Schema.Number.check(Schema.makeFilter((code) => code !== 200)) }));

/** It throws for half of a surrogate pair. */
const encode = (text: string) =>
    Effect.try(() => encodeURIComponent(text)).pipe(Effect.catch(({ cause }) => failDelivery(cause)));

export default defineProvider(
    "Bark",
    Settings,
    Effect.fnUntraced(function* ({ apiVersion, barkEndpoint, barkGroup, barkSound }, { text, heartbeat }) {
        const http = yield* OutgoingHttp;
        const endpoint = barkEndpoint.replace(/\/$/, "");
        const status = heartbeat?.status === UP ? "Monitor Up" : "Monitor Down";
        const title = `iglo.monitor ${heartbeat ? status : "Message"}`;
        const isV1 = apiVersion === "v1" || apiVersion === undefined || apiVersion === null;
        const response = yield* isV1
            ? http.get(
                  `${endpoint}/${yield* encode(title)}/${yield* encode(text)}` +
                      `?icon=${ICON}&group=${String(barkGroup ?? GROUP)}&sound=${String(barkSound ?? SOUND)}`
              )
            : http.post(endpoint, {
                  title,
                  body: text,
                  icon: ICON,
                  sound: barkSound || SOUND,
                  group: barkGroup || GROUP,
              });
        const answer = answerOf(response);
        if (isRefusal(answer)) {
            return yield* failWith("Bark did not accept the message", answer);
        }
        return `Bark notification succeed: ${response.statusText}`;
    })
);
