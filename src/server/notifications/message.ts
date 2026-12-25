import { createHash } from "node:crypto";
import * as Effect from "effect/Effect";
import { Liquid } from "liquidjs";
import { DOWN, UP } from "@/constants";
import { failDelivery, tryDelivery } from "@/server/notifications/delivery-failed";
import { SettingsStore } from "@/server/services/settings-store";
import type { AlertStatus } from "@/server/status-change";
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
    /** The names of its groups, from the outermost one, and its own name at the end. */
    readonly path?: ReadonlyArray<string>;
    /** The same names, joined for the owner to read. */
    readonly pathName?: string;
    readonly tags?: ReadonlyArray<{ readonly name: string; readonly value?: string | null }>;
}

/** What `Heartbeat.toJSON` returns, with the time in the time zone of the server. */
export interface HeartbeatDetails {
    readonly monitorID?: number | string;
    readonly status: AlertStatus;
    readonly msg?: string | null;
    readonly ping?: number | null;
    readonly time?: string;
    readonly timezone?: string;
    readonly timezoneOffset?: string;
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

/** The host that a monitor checks, or its address if it has none. */
export function targetOf({ type, hostname, port, url }: MonitorDetails) {
    if (type === "port") {
        return port ? `${hostname}:${port}` : hostname;
    }
    return hostname ?? url;
}

/** What an incident of a service is for: a monitor, or a message without one, so that another message gets its own. */
export function incidentIdOf({ text, monitor }: Message) {
    const id = `iglo.monitor/${monitor ? monitor.id : text}`;
    // PagerDuty takes 255 characters, and Splunk On-Call 512.
    return id.length <= 255 ? id : `iglo.monitor/${createHash("sha256").update(text).digest("hex")}`;
}

/** A title for a service that shows the text of the message below it. */
export function statusTitle({ monitor, heartbeat }: Message) {
    return monitor && heartbeat
        ? `iglo.monitor Monitor ${heartbeat.status === UP ? "Up" : "Down"} ${monitor.name}`
        : "iglo.monitor Message";
}

/** An alert with its time, or the text of another message. */
export function alertWithTime({ text, monitor, heartbeat }: Message) {
    return monitor && heartbeat
        ? {
              title: `iglo.monitor Alert: ${monitor.name}`,
              body:
                  `${heartbeat.status === UP ? "[✅ Up]" : "[🔴 Down]"} ${heartbeat.msg}\n` +
                  `Time (${heartbeat.timezone}): ${heartbeat.localDateTime}`,
          }
        : { title: "iglo.monitor Alert", body: text };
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

export const renderTemplate = (template: string, message: Message) => tryDelivery(() => renderText(template, message));

const readBaseURL = Effect.fnUntraced(function* () {
    const settings = yield* SettingsStore;
    const baseURL = yield* settings.read("primaryBaseURL").pipe(Effect.catch(({ cause }) => failDelivery(cause)));
    return baseURL ? String(baseURL) : undefined;
});

/** The address of the page of a monitor, if the server knows its own address and the message has a monitor. */
export const linkTo = Effect.fn("linkTo")(function* (monitor: MonitorDetails | null) {
    const baseURL = yield* readBaseURL();
    return baseURL && monitor ? baseURL + getMonitorRelativeURL(String(monitor.id)) : undefined;
});

/** The same, but a message without a monitor leads to the start page. */
export const linkToApp = Effect.fn("linkToApp")(function* (monitor: MonitorDetails | null) {
    const baseURL = yield* readBaseURL();
    return baseURL && baseURL + (monitor ? getMonitorRelativeURL(String(monitor.id)) : "/");
});
