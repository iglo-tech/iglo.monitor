import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { UP } from "@/constants";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ templateKey: anySetting });

export default defineProvider(
    "SpugPush",
    Settings,
    Effect.fnUntraced(function* (settings, { text, monitor, heartbeat }) {
        const http = yield* OutgoingHttp;
        const isUp = heartbeat?.status === UP;
        yield* http.post(
            `https://push.spug.cc/send/${String(settings.templateKey)}`,
            monitor && heartbeat
                ? {
                      title: `iglo.monitor 「${monitor.name}」 is ${isUp ? "Up" : "Down"}`,
                      content: `${isUp ? "[✅ Up]" : "[🔴 Down]"} ${heartbeat.msg}`,
                  }
                : { title: "iglo.monitor Message", content: text }
        );
        return "Sent Successfully.";
    })
);
