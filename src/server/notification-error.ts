import * as Redacted from "effect/Redacted";
import { STATUS_CODES } from "node:http";
import { HttpClientError, proxyAddresses } from "@/server/http-client";
import { PrivateText } from "@/server/private-text";

const MAX_MESSAGE_LENGTH = 500;
const MAX_JSON_LENGTH = 10_000;
// One for each address of a host, usually two.
const MAX_CAUSES = 5;
// Also a temporary value, which is not in the settings.
const AUTHORIZATION = /\b(basic|bearer)\W+\w{6}|vapid\W+[tk]=|eyJ[\w-]{4,}\.[\w-]{4,}\./i;
const MESSAGE_FIELDS = [
    "message",
    "msg",
    "error_description",
    "error_message",
    "error_msg",
    "errormessage",
    "errormsg",
    "errmsg",
    "errordescription",
    "description",
    "detail",
    "details",
    "reason",
    "title",
    "error",
    "errors",
];

/** A failure that a provider describes with its own fixed text. What the service answered goes into `reply`. */
export class DeliveryError extends Error {
    declare readonly reply: unknown;

    constructor(message: string, reply?: unknown) {
        super(message);
        this.name = "DeliveryError";
        // Not enumerable: only for the boundary.
        Object.defineProperty(this, "reply", { value: reply, enumerable: false });
    }
}

// oxlint-disable-next-line quality/no-unknown-returns -- Any thrown value is read by its run-time type.
function field(value: unknown, name: string): unknown {
    return typeof value === "object" && value !== null
        ? Object.getOwnPropertyDescriptor(value, name)?.value
        : undefined;
}

// oxlint-disable-next-line quality/no-unknown-returns -- Any JSON, of which only a known field is shown.
function parseReply(text: string): unknown {
    if (!/^\s*[[{]/.test(text)) {
        return text;
    }
    try {
        return text.length <= MAX_JSON_LENGTH ? JSON.parse(text) : undefined;
    } catch {
        return undefined;
    }
}

/** The message in the answer of a service: a plain text, or the first known field that has one. */
function findMessage(reply: unknown, depth = 0): string | undefined {
    if (typeof reply === "string") {
        const content = depth === 0 ? parseReply(reply) : reply;
        return typeof content === "string" ? content : findMessage(content, depth + 1);
    }
    if (typeof reply !== "object" || reply === null || depth > 4) {
        return undefined;
    }
    if (Array.isArray(reply)) {
        return findMessage(reply[0], depth + 1);
    }
    const names = Object.keys(reply);
    for (const known of MESSAGE_FIELDS) {
        const name = names.find((candidate) => candidate.toLowerCase() === known);
        const message = name === undefined ? undefined : findMessage(field(reply, name), depth + 1);
        if (message) {
            return message;
        }
    }
    return undefined;
}

interface Delivery {
    notification: unknown;
    message: unknown;
    monitor: unknown;
    heartbeat: unknown;
    /** The proxy for notifications, from the configuration. */
    proxy: Redacted.Redacted | undefined;
    /** The proxies of the program that sends the message, if it is not the server. */
    programProxies?: ReadonlyArray<string>;
}

/** The logins for the proxies. A proxy can answer instead of the service and repeat them. */
const proxyLogins = ({ proxy: configured, programProxies = [] }: Delivery) =>
    [...proxyAddresses(configured && Redacted.value(configured)), ...programProxies].map((proxy) => {
        // From the text and not from a URL, because it can have a login without being valid.
        const login = /^(?:[a-z][\w+.-]*:\/\/)?([^]*)@/i.exec(proxy.trim())?.[1] ?? "";
        const [user, password = ""] = login.split(/:([^]*)/);
        return { user, password };
    });

function privateTextOf(delivery: Delivery) {
    const { notification, message, monitor, heartbeat } = delivery;
    const text = new PrivateText();
    for (const { user, password } of proxyLogins(delivery)) {
        text.addSetting(user, "", true);
        text.addSetting(password, "", true);
    }
    if (typeof notification === "object" && notification !== null) {
        for (const [name, value] of Object.entries(notification)) {
            // The type is the name of the service.
            if (name !== "type") {
                text.addSetting(value, name);
            }
        }
    }
    for (const content of [message, field(heartbeat, "msg")]) {
        if (typeof content === "string") {
            text.addText(content);
        }
    }
    for (const address of [field(monitor, "url"), field(monitor, "hostname")]) {
        if (typeof address === "string") {
            text.addPrivateAddress(address);
        }
    }
    return text;
}

function describe(error: unknown, delivery: Delivery) {
    const privateText = privateTextOf(delivery);
    const logins = new PrivateText();
    proxyLogins(delivery).forEach(({ user, password }) => logins.addLogin(user, password));
    /** A text from outside in one line, or nothing if it is long, a page or has something private. */
    const show = (text: unknown, isOwn = false) => {
        if (typeof text !== "string" || text.length > MAX_MESSAGE_LENGTH) {
            return undefined;
        }
        const line = text.replaceAll(/[\s\p{Cc}]+/gu, " ").trim();
        const isPrivate = AUTHORIZATION.test(line) || privateText.isIn(line) || (!isOwn && logins.isIn(line));
        return line === "" || line.startsWith("<") || isPrivate ? undefined : line;
    };
    const showCode = (value: unknown) => {
        const code = field(value, "code");
        return typeof code === "string" && /^\w{1,50}$/.test(code) && show(code, value instanceof HttpClientError)
            ? ` (code=${code})`
            : "";
    };
    const showStatus = () => {
        // Otherwise it is a part of an answer that a provider threw.
        if (!(error instanceof Error)) {
            return "";
        }
        // The code of a mail server.
        const responseCode = field(error, "responseCode");
        if (typeof responseCode === "number") {
            return ` (SMTP ${responseCode})`;
        }
        const response = field(error, "response");
        const status = field(response, "status");
        if (typeof status !== "number") {
            return "";
        }
        const url = field(response, "url");
        const host = typeof url === "string" ? URL.parse(url)?.host : undefined;
        return ` (HTTP ${[status, STATUS_CODES[status], host && `from ${host}`].filter(Boolean).join(" ")})`;
    };
    const showCause = () => {
        const cause = field(error, "cause");
        const errors = [field(error, "errors"), field(cause, "errors")].find((list) => Array.isArray(list));
        if (Array.isArray(errors)) {
            const causes = errors
                .slice(0, MAX_CAUSES)
                .map((item: unknown) => (show(field(item, "message")) ?? "") + showCode(item));
            return ` - caused by: ${causes.filter(Boolean).join("; ")}`;
        }
        const message = show(field(cause, "message"));
        return message ? ` - cause: ${message}` : "";
    };

    const isOwnText = error instanceof DeliveryError || error instanceof HttpClientError;
    const message = typeof error === "string" ? error : field(error, "message");
    const text = isOwnText ? error.message : (show(message) ?? "The delivery failed");
    const answer = show(findMessage(field(error, "reply") ?? field(field(error, "response"), "data")));
    return text + showCode(error) + showStatus() + showCause() + (answer ? `: ${answer}` : "");
}

function framesOf(error: unknown) {
    const stack = field(error, "stack");
    const message = field(error, "message");
    if (
        !(error instanceof Error) ||
        typeof stack !== "string" ||
        typeof message !== "string" ||
        !stack.includes(message)
    ) {
        return "";
    }
    const frames = stack.slice(stack.indexOf(message) + message.length).split("\n");
    return frames
        .filter((line) => /^\s+at /.test(line))
        .map((line) => `\n${line}`)
        .join("");
}

/**
 * The error that a failed delivery reports: what went wrong, the status, the host and the message of the service. That
 * message is optional: if it has anything of the settings, the notification or the monitor address, it is left out.
 */
export function describeDeliveryError(error: unknown, delivery: Delivery) {
    try {
        const described = new Error(describe(error, delivery));
        described.stack = `Error: ${described.message}${framesOf(error)}`;
        return described;
    } catch {
        return new Error("The delivery failed");
    }
}
