import * as Effect from "effect/Effect";
import { Liquid } from "liquidjs";
import { DOWN } from "@/constants";
import { DeliveryFailed } from "@/server/notifications/delivery-failed";
import { SettingsStore } from "@/server/services/settings-store";
import * as Schema from "effect/Schema";
import { getMonitorRelativeURL } from "@/util/monitor-url";

/** What `Monitor.toJSON` returns, with the fields that providers read. Templates and webhooks get all of them. */
export interface MonitorDetails {
    readonly id: number | string;
    readonly name: string;
    readonly type?: string;
    readonly subtype?: string | null;
    readonly url?: string | null;
    readonly hostname?: string | null;
    readonly port?: number | string | null;
}

/** What `Heartbeat.toJSON` returns, with the time in the time zone of the server. */
export interface HeartbeatDetails {
    readonly status: number;
    readonly msg?: string | null;
    readonly ping?: number | null;
    readonly time?: string;
    readonly timezone?: string;
    readonly localDateTime?: string;
    /** With an up alert, if the server knows when the monitor went down. */
    readonly lastDownTime?: string;
}

/**
 * A message for the owner. An alert has a monitor and a heartbeat. A test message, and a warning about a certificate
 * or a domain, has neither.
 */
export interface Message {
    readonly text: string;
    readonly monitor: MonitorDetails | null;
    readonly heartbeat: HeartbeatDetails | null;
}

/** The address that a monitor checks, for the owner to read. */
export function addressOf(monitor: MonitorDetails | null) {
    if (!monitor) {
        return "";
    }
    switch (monitor.type) {
        case "push":
            return "Heartbeat";
        case "ping":
        case "dns":
            return monitor.hostname;
        case "port":
        case "gamedig":
        case "steam":
            return monitor.port ? `${monitor.hostname}:${monitor.port}` : monitor.hostname;
        case "globalping":
            switch (monitor.subtype) {
                case "ping":
                case "dns":
                    return monitor.hostname;
                case "http":
                    return monitor.url;
                default:
                    return "";
            }
        default:
            return ["https://", "http://", ""].includes(monitor.url ?? "") &&
                monitor.url !== null &&
                monitor.url !== undefined
                ? ""
                : monitor.url;
    }
}

/** Renders a template of the owner. It throws or rejects if the template is not valid. */
export function renderText(template: string, { text, monitor, heartbeat }: Message): Promise<string> {
    const engine = new Liquid({
        root: "./no-such-directory-iglo-monitor",
        relativeReference: false,
        dynamicPartials: false,
    });
    const status = heartbeat ? (heartbeat.status === DOWN ? "🔴 Down" : "✅ Up") : "⚠️ Test";
    const name = monitor ? monitor.name : "Monitor Name not available";
    const hostnameOrURL = monitor ? addressOf(monitor) : "testing.hostname";
    return engine.render(engine.parse(template), {
        // for v1 compatibility, to be removed in v3
        STATUS: status,
        NAME: name,
        HOSTNAME_OR_URL: hostnameOrURL,

        // variables which are officially supported
        status,
        name,
        hostnameOrURL,
        monitorJSON: monitor,
        heartbeatJSON: heartbeat,
        msg: text,
    });
}

export const renderTemplate = (template: string, message: Message) =>
    Effect.tryPromise({ try: () => renderText(template, message), catch: DeliveryFailed.from });

/** The address of the page of a monitor, if the server knows its own address and the message has a monitor. */
export const linkTo = Effect.fn("linkTo")(function* (monitor: MonitorDetails | null) {
    const settings = yield* SettingsStore;
    const baseURL = yield* settings
        .get("primaryBaseURL", Schema.Unknown)
        .pipe(Effect.mapError((error) => DeliveryFailed.from(error._tag === "SettingsError" ? error.cause : error)));
    return baseURL && monitor ? `${String(baseURL)}${getMonitorRelativeURL(String(monitor.id))}` : undefined;
});
