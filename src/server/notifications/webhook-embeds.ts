// What Discord and Fluxer share: Fluxer takes the same messages.

import dayjs from "dayjs";
import utc from "dayjs/plugin/utc";
import * as Effect from "effect/Effect";
import { DOWN, UP } from "@/constants";
import { failDelivery } from "@/server/notifications/delivery-failed";
import { addressOf, renderTemplate } from "@/server/notifications/message";
import type { HeartbeatDetails, Message, MonitorDetails } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { templateSetting } from "@/server/notifications/provider";

dayjs.extend(utc);

const AVATAR = "https://raw.githubusercontent.com/iglo-tech/iglo.monitor/main/public/icon.png";

export const parseAddress = (address: unknown) =>
    Effect.try(() => new URL(String(address))).pipe(Effect.catch(({ cause }) => failDelivery(cause)));

const hasAvatar = (webhook: unknown) =>
    webhook === null ||
    webhook === undefined ||
    (typeof webhook === "object" && "avatar" in webhook && Boolean(webhook.avatar));

/** Our avatar, for a webhook that has none. If the service does not tell, we leave the webhook as it is. */
export const avatarFor = Effect.fnUntraced(function* (address: string) {
    const http = yield* OutgoingHttp;
    const isSet = yield* http.get(address).pipe(
        Effect.map(({ data }) => hasAvatar(data)),
        Effect.catch(() => Effect.succeed(true))
    );
    return isSet ? {} : { avatar_url: AVATAR };
});

/** The text to send, or nothing if the message is an alert that is sent as an embed. */
export const contentOf = Effect.fnUntraced(function* (format: unknown, storedTemplate: unknown, message: Message) {
    const { text, monitor, heartbeat } = message;
    if (format === "minimalist") {
        if (!monitor || !heartbeat) {
            return `Test: ${text}`;
        }
        return heartbeat.status === DOWN ? `🔴 ${monitor.name} is down.` : `🟢 ${monitor.name} is up.`;
    }
    const template = format === "custom" ? yield* templateSetting(storedTemplate) : "";
    if (template !== "") {
        return yield* renderTemplate(template, message);
    }
    return monitor && heartbeat ? undefined : text;
});

function formatDuration(timeInSeconds: number) {
    const hours = Math.floor(timeInSeconds / 3600);
    const minutes = Math.floor((timeInSeconds % 3600) / 60);
    const seconds = timeInSeconds % 60;
    const parts = [
        hours > 0 && `${hours}h`,
        minutes > 0 && `${minutes}m`,
        // Only below an hour.
        seconds > 0 && hours === 0 && `${seconds}s`,
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(" ") : "0s";
}

const secondsOf = (time: string | undefined) => dayjs.utc(time).unix();
/** The service shows the full date and time in the time zone of the reader. */
const wentOfflineField = (seconds: number) => ({ name: "Went Offline", value: `<t:${seconds}:F>` });

function downtimeFields({ time, lastDownTime }: HeartbeatDetails) {
    if (!lastDownTime) {
        return [];
    }
    const wentOffline = secondsOf(lastDownTime);
    return [
        ...(wentOffline ? [wentOfflineField(wentOffline)] : []),
        { name: "Downtime Duration", value: formatDuration(secondsOf(time) - wentOffline) },
    ];
}

/** An alert for a monitor that went down or is up again. There is none for another status. */
export function embedFor(
    monitor: MonitorDetails,
    heartbeat: HeartbeatDetails,
    options: { hidesAddress: boolean; timestamp?: string }
) {
    const { status, msg, ping, time, timezone, localDateTime } = heartbeat;
    const { hidesAddress, timestamp } = options;
    const address = addressOf(monitor);
    const service = [
        { name: "Service Name", value: monitor.name },
        ...(!hidesAddress && address
            ? [{ name: monitor.type === "push" ? "Service Type" : "Service URL", value: address }]
            : []),
    ];
    const localTime = { name: `Time (${timezone})`, value: localDateTime };
    if (status === DOWN) {
        return {
            title: `❌ Your service ${monitor.name} went down. ❌`,
            color: 0xff_00_00,
            timestamp,
            fields: [...service, wentOfflineField(secondsOf(time)), localTime, { name: "Error", value: msg ?? "N/A" }],
        };
    }
    if (status === UP) {
        return {
            title: `✅ Your service ${monitor.name} is up! ✅`,
            color: 0x00_ff_00,
            timestamp,
            fields: [
                ...service,
                ...downtimeFields(heartbeat),
                localTime,
                ...(ping === null || ping === undefined ? [] : [{ name: "Ping", value: `${ping} ms` }]),
            ],
        };
    }
    return undefined;
}
