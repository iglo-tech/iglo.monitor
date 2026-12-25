import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { UP } from "@/constants";
import { addressOf, linkTo, renderTemplate } from "@/server/notifications/message";
import type { HeartbeatDetails, MonitorDetails } from "@/server/notifications/message";
import { adoptBaseURL } from "@/server/notifications/old-base-url";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({
    slackwebhookURL: anySetting,
    slackchannel: anySetting,
    slackusername: anySetting,
    slackiconemo: anySetting,
    slackchannelnotify: anySetting,
    slackrichmessage: anySetting,
    slackIncludeGroupName: anySetting,
    slackUseTemplate: anySetting,
    slackTemplate: anySetting,
    /** The address of this server, from an old version. */
    slackbutton: Schema.optional(Schema.Json),
});

/** Slack refuses a button with another address. */
function publicAddressOf(monitor: MonitorDetails | null) {
    const address = addressOf(monitor);
    const url = address ? URL.parse(address) : null;
    return url && (url.hostname === "localhost" || /^[^\s.]+\.\S{2,}$/.test(url.hostname)) ? url.href : undefined;
}

const button = (text: string, value: string, url: string) => ({
    type: "button",
    text: { type: "plain_text", text },
    value,
    url,
});

function blocksOf(alert: {
    title: string;
    text: string;
    groups: string;
    monitor: MonitorDetails | null;
    heartbeat: HeartbeatDetails;
    link: string | undefined;
}) {
    const { title, text, groups, monitor, heartbeat, link } = alert;
    const address = publicAddressOf(monitor);
    const buttons = [
        ...(link === undefined ? [] : [button("Visit iglo.monitor", "iglo.monitor", link)]),
        ...(address === undefined ? [] : [button("Visit site", "Site", address)]),
    ];
    return [
        { type: "header", text: { type: "plain_text", text: title } },
        ...(groups ? [{ type: "context", elements: [{ type: "mrkdwn", text: `_${groups}_` }] }] : []),
        {
            type: "section",
            fields: [
                { type: "mrkdwn", text: `*Message*\n${text}` },
                { type: "mrkdwn", text: `*Time (${heartbeat.timezone})*\n${heartbeat.localDateTime}` },
            ],
        },
        ...(buttons.length > 0 ? [{ type: "actions", elements: buttons }] : []),
    ];
}

export default defineProvider(
    "slack",
    Settings,
    Effect.fnUntraced(function* (settings, message) {
        const { monitor, heartbeat } = message;
        const http = yield* OutgoingHttp;
        const text = settings.slackchannelnotify ? `${message.text} <!channel>` : message.text;
        const sender = {
            channel: settings.slackchannel,
            username: settings.slackusername,
            icon_emoji: settings.slackiconemo,
        };
        if (!heartbeat) {
            yield* http.post(settings.slackwebhookURL, { text, ...sender });
            return "Sent Successfully.";
        }
        const link = yield* linkTo(monitor);
        if (settings.slackUseTemplate) {
            const rendered = yield* renderTemplate(String(settings.slackTemplate), { ...message, text });
            yield* http.post(settings.slackwebhookURL, { text: rendered, ...sender });
            return "Sent Successfully.";
        }
        const title = monitor?.name || "iglo.monitor Alert";
        const groups = (settings.slackIncludeGroupName ?? true) ? (monitor?.path ?? []).slice(0, -1).join(" / ") : "";
        // The link of this message is still without the old address.
        if (settings.slackbutton) {
            yield* adoptBaseURL(settings.slackbutton);
        }
        yield* http.post(
            settings.slackwebhookURL,
            settings.slackrichmessage
                ? {
                      text,
                      ...sender,
                      attachments: [
                          {
                              color: heartbeat.status === UP ? "#2eb886" : "#e01e5a",
                              blocks: blocksOf({ title, text, groups, monitor, heartbeat, link }),
                          },
                      ],
                  }
                : { text: `${groups ? `_${groups}_\n` : ""}${title}\n${text}`, ...sender, attachments: [] }
        );
        return "Sent Successfully.";
    })
);
