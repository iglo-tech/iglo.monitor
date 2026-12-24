import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { UP } from "@/constants";
import { failWith } from "@/server/notifications/delivery-failed";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { answerOf, anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ templateKey: anySetting });

const isAccepted = Schema.is(Schema.Struct({ code: Schema.Literal(200) }));

export default defineProvider(
    "SpugPush",
    Settings,
    Effect.fnUntraced(function* (settings, { text, monitor, heartbeat }) {
        const http = yield* OutgoingHttp;
        const isUp = heartbeat?.status === UP;
        const response = yield* http.post(
            `https://push.spug.cc/send/${String(settings.templateKey)}`,
            monitor && heartbeat
                ? {
                      title: `iglo.monitor 「${monitor.name}」 is ${isUp ? "Up" : "Down"}`,
                      content: `${isUp ? "[✅ Up]" : "[🔴 Down]"} ${heartbeat.msg}`,
                  }
                : { title: "iglo.monitor Message", content: text }
        );
        const answer = answerOf(response);
        if (!isAccepted(answer)) {
            return yield* failWith("SpugPush did not accept the message", answer);
        }
        return "Sent Successfully.";
    })
);
