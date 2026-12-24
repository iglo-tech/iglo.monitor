import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DOWN, UP } from "@/constants";
import { linkTo } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ heiiOnCallApiKey: anySetting, heiiOnCallTriggerId: anySetting });

export default defineProvider(
    "HeiiOnCall",
    Settings,
    Effect.fnUntraced(function* (settings, { text, monitor, heartbeat }) {
        const http = yield* OutgoingHttp;
        const link = yield* linkTo(monitor);
        // A copy: the next notification of the same alert gets this heartbeat.
        const payload = { ...heartbeat, ...(link !== undefined && { url: link }), ...(!heartbeat && { msg: text }) };
        // https://heiioncall.com/docs#manual-triggers
        const trigger = `https://heiioncall.com/triggers/${String(settings.heiiOnCallTriggerId)}/`;
        const options = {
            headers: {
                Accept: "application/json",
                "Content-Type": "application/json",
                Authorization: `Bearer ${String(settings.heiiOnCallApiKey)}`,
            },
        };
        if (!heartbeat || heartbeat.status === DOWN) {
            yield* http.post(`${trigger}alert`, payload, options);
        } else if (heartbeat.status === UP) {
            yield* http.post(`${trigger}resolve`, payload, options);
        }
        return "Sent Successfully.";
    })
);
