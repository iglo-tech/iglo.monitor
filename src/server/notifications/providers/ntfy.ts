import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DOWN } from "@/constants";
import { renderTemplate } from "@/server/notifications/message";
import type { Message } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider, templateSetting } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    ntfyserverurl: anySetting,
    ntfytopic: anySetting,
    ntfyPriority: anySetting,
    ntfyPriorityDown: anySetting,
    ntfyAuthenticationMethod: anySetting,
    ntfyusername: anySetting,
    ntfypassword: anySetting,
    ntfyaccesstoken: anySetting,
    ntfyIcon: anySetting,
    ntfyCall: anySetting,
    ntfyUseTemplate: anySetting,
    ntfyCustomTitle: anySetting,
    ntfyCustomMessage: anySetting,
});
type Settings = typeof Settings.Type;

function authorizationOf(settings: Settings) {
    switch (settings.ntfyAuthenticationMethod) {
        case "usernamePassword": {
            const login = `${String(settings.ntfyusername)}:${String(settings.ntfypassword)}`;
            return `Basic ${Buffer.from(login).toString("base64")}`;
        }
        case "accessToken":
            return `Bearer ${String(settings.ntfyaccesstoken)}`;
        default:
            return undefined;
    }
}

function priorityOf(settings: Settings, status: number) {
    const priority = settings.ntfyPriority || 4;
    if (status !== DOWN) {
        return priority;
    }
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The form stores a number. ntfy refuses anything else.
    return settings.ntfyPriorityDown || (priority === 5 ? priority : (priority as number) + 1);
}

/** What ntfy shows, without the templates of the owner. */
function contentOf(settings: Settings, { text, monitor, heartbeat }: Message) {
    if (!monitor || !heartbeat) {
        return {
            title: `${String(settings.ntfytopic)} [iglo.monitor]`,
            message: text,
            priority: settings.ntfyPriority,
            tags: ["test_tube"],
        };
    }
    const isDown = heartbeat.status === DOWN;
    const monitorTags = (monitor.tags ?? []).map(({ name, value }) => (value ? `${name}: ${value}` : name));
    return {
        message: heartbeat.msg,
        priority: priorityOf(settings, heartbeat.status),
        title: `${monitor.name} ${isDown ? "Down" : "Up"} [iglo.monitor]`,
        tags: [isDown ? "red_circle" : "green_circle", ...monitorTags],
        ...(monitor.url &&
            monitor.url !== "https://" && {
                actions: [{ action: "view", label: `Open ${monitor.name}`, url: monitor.url }],
            }),
        ...(Boolean(settings.ntfyIcon) && { icon: settings.ntfyIcon }),
    };
}

export default defineProvider(
    "ntfy",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const http = yield* OutgoingHttp;
        const authorization = authorizationOf(settings);
        const title = settings.ntfyUseTemplate ? yield* templateSetting(settings.ntfyCustomTitle) : "";
        const body = settings.ntfyUseTemplate ? yield* templateSetting(settings.ntfyCustomMessage) : "";
        yield* http.post(
            settings.ntfyserverurl,
            {
                topic: settings.ntfytopic,
                ...contentOf(settings, message),
                ...(title && { title: yield* renderTemplate(title, message) }),
                ...(body && { message: yield* renderTemplate(body, message) }),
            },
            {
                headers: {
                    ...(authorization && { Authorization: authorization }),
                    ...(Boolean(settings.ntfyCall) && { "X-Call": String(settings.ntfyCall) }),
                },
            }
        );
        return "Sent Successfully.";
    })
);
