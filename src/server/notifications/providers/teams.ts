import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DOWN, UP } from "@/constants";
import { addressOf, linkTo } from "@/server/notifications/message";
import type { HeartbeatDetails, MonitorDetails } from "@/server/notifications/message";
import { OutgoingHttp } from "@/server/notifications/outgoing-http";
import { anySetting, defineProvider } from "@/server/notifications/provider";

const Settings = Schema.Struct({ webhookUrl: anySetting, teamsEnableTags: anySetting });

function describeStatus(status: number | undefined, name: string | undefined) {
    switch (status) {
        case DOWN:
            return { symbol: "🔴 ", text: `[${name}] went down`, style: "attention" };
        case UP:
            return { symbol: "✅ ", text: `[${name}] is back online`, style: "good" };
        default:
            return { symbol: "", text: "Notification", style: "emphasis" };
    }
}

const openUrl = (title: string, url: string) => ({ type: "Action.OpenUrl", title, url });

const tagsOf = (tags: NonNullable<MonitorDetails["tags"]>) => ({
    type: "Container",
    layouts: [{ type: "Layout.Flow", columnSpacing: "Small", rowSpacing: "Small", horizontalItemsAlignment: "Left" }],
    items: tags.map(({ name, value }) => ({
        type: "Badge",
        text: value ? `${name}: ${value}` : name,
        size: "Medium",
        style: "Accent",
    })),
});

function cardFor(
    heartbeat: Partial<HeartbeatDetails>,
    monitor: MonitorDetails | null,
    { link, showsTags }: { link: string | undefined; showsTags: boolean }
) {
    const status = describeStatus(heartbeat.status, monitor?.name);
    const target = addressOf(monitor);
    const address = target === "https://" ? "" : target;
    const time = heartbeat.timezone ? `${heartbeat.localDateTime} (${heartbeat.timezone})` : heartbeat.localDateTime;
    const facts = [
        ...(heartbeat.msg ? [{ title: "Description", value: heartbeat.msg }] : []),
        ...(monitor?.name ? [{ title: "Monitor", value: monitor.name }] : []),
        ...(address ? [{ title: "URL", value: `[${address}](${address})` }] : []),
        ...(heartbeat.localDateTime ? [{ title: "Time", value: time }] : []),
    ];
    const actions = [
        ...(link === undefined ? [] : [openUrl("Visit iglo.monitor", link)]),
        ...(address ? [openUrl("Visit Monitor URL", address)] : []),
    ];
    const logo = {
        type: "Image",
        width: "32px",
        style: "Person",
        url: "https://raw.githubusercontent.com/iglo-tech/iglo.monitor/main/public/icon.png",
        altText: "iglo.monitor Logo",
    };
    const title = { type: "TextBlock", size: "Medium", weight: "Bolder", text: `**${status.text}**` };
    const subtitle = {
        type: "TextBlock",
        size: "Small",
        weight: "Default",
        text: "iglo.monitor Alert",
        isSubtle: true,
        spacing: "None",
    };
    const header = {
        type: "ColumnSet",
        style: status.style,
        columns: [
            { type: "Column", width: "auto", verticalContentAlignment: "Center", items: [logo] },
            { type: "Column", width: "stretch", items: [title, subtitle] },
        ],
    };
    const tags = (showsTags && monitor?.tags) || [];
    return {
        type: "message",
        // The text of the push notification.
        summary: `${status.symbol}${status.text}`,
        attachments: [
            {
                contentType: "application/vnd.microsoft.card.adaptive",
                contentUrl: "",
                content: {
                    type: "AdaptiveCard",
                    body: [
                        { type: "Container", verticalContentAlignment: "Center", items: [header] },
                        { type: "FactSet", separator: false, facts },
                        ...(tags.length > 0 ? [tagsOf(tags)] : []),
                        { type: "ActionSet", actions },
                    ],
                    $schema: "http://adaptivecards.io/schemas/adaptive-card.json",
                    version: "1.5",
                },
            },
        ],
    };
}

export default defineProvider(
    "teams",
    Settings,
    Effect.fnUntraced(function* (settings, { text, monitor, heartbeat }) {
        const http = yield* OutgoingHttp;
        const card = heartbeat
            ? cardFor(heartbeat, monitor, {
                  link: yield* linkTo(monitor),
                  showsTags: Boolean(settings.teamsEnableTags),
              })
            : cardFor({ msg: text }, null, { link: undefined, showsTags: false });
        yield* http.post(settings.webhookUrl, card);
        return "Sent Successfully.";
    })
);
