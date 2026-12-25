import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { linkToApp } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ stackfieldwebhookURL: anySetting });

export default defineProvider(
    "stackfield",
    Settings,
    Effect.fnUntraced(function* (settings, { text, monitor }) {
        const http = yield* OutgoingHttp;
        const link = yield* linkToApp(monitor);
        // https://www.stackfield.com/help/formatting-messages-2001
        const title = [
            "+iglo.monitor Alert+",
            ...(monitor?.name ? [`*${monitor.name}*`] : []),
            text,
            ...(link ? [link] : []),
        ].join("\n");
        yield* http.post(settings.stackfieldwebhookURL, { Title: title });
        return "Sent Successfully.";
    })
);
