import { expect, test } from "bun:test";
import { createHmac, X509Certificate } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { projectRoot, record, string } from "./harness";
import type { Fields } from "./harness";
import { stubCertificate } from "./outbound-stub";
import type { OutboundRequest } from "./outbound-stub";

const HOUR = 3_600_000;
const TOKYO = 9 * HOUR;
const { version } = record(JSON.parse(fs.readFileSync(path.join(projectRoot, "package.json"), "utf8")));
const certificateEnd = Date.parse(new X509Certificate(stubCertificate.cert).validTo);

/** The ports of the local servers that a test starts. They are different in every run. */
export const localPorts = new Set<number>();

/**
 * Replaces what is different in every run, but only if it is right: a time has to lie between `since` and now. A value
 * that is wrong stays as it is, so that it does not match the snapshot.
 */
export function stable(text: string, since: number) {
    const now = Date.now();
    // Some times are cut to the second.
    const isCurrent = (time: number) => time > since - 1000 && time <= now;
    const isUntilExpiry = (days: string) =>
        [since, now].some((time) => Math.abs((certificateEnd - time) / (24 * HOUR) - Number(days)) <= 1);
    const isElapsed = (seconds: string) => Number(seconds) * 1000 <= now - since + 1000;
    const nameTime = (match: string, unit: string) => {
        const time = Date.parse(`${match.replaceAll("%3A", ":").replace(/ |\+|%20/, "T")}Z`);
        if (isCurrent(time)) {
            return `<UTC time${unit}>`;
        }
        return isCurrent(time - TOKYO) ? `<Tokyo time${unit}>` : match;
    };
    return text
        .replaceAll(/\d{4}-\d\d-\d\dT\d\d(:|%3A)\d\d\1\d\d\.\d{3}Z/g, (match) =>
            isCurrent(Date.parse(match.replaceAll("%3A", ":"))) ? "<ISO time>" : match
        )
        .replaceAll(/\d{4}-\d\d-\d\d( |\+|%20)\d\d(:|%3A)\d\d\2\d\d\.\d{3}/g, (match) => nameTime(match, " in ms"))
        .replaceAll(/\d{4}-\d\d-\d\d( |\+|%20)\d\d(:|%3A)\d\d\2\d\d/g, (match) => nameTime(match, ""))
        .replaceAll(/("duration": ?)(\d+)(?=, ?"retries")/g, (match, name: string, seconds: string) =>
            isElapsed(seconds) ? `${name}"<duration>"` : match
        )
        .replaceAll(/("Downtime Duration", ?"value": ?")(\d+)s(?=")/g, (match, name: string, seconds: string) =>
            isElapsed(seconds) ? `${name}<duration>` : match
        )
        .replaceAll(/\b\d{13}\b/g, (match) => (isCurrent(Number(match)) ? "<milliseconds>" : match))
        .replaceAll(/\b\d{10}\b/g, (match) => {
            const time = Number(match) * 1000;
            const hours = Math.round((time - now) / HOUR);
            if (!isCurrent(time - hours * HOUR)) {
                return match;
            }
            return hours === 0 ? "<seconds>" : `<seconds, ${hours} h off>`;
        })
        .replaceAll(/\b20\d{6}\b/g, (match) =>
            [since, now].some((time) => match === new Date(time).toISOString().slice(0, 10).replaceAll("-", ""))
                ? "<UTC date>"
                : match
        )
        .replaceAll(
            /(will(?:\+|%20| )expire(?:\+|%20| )in(?:\+|%20| ))(\d{4,})/g,
            (match, start: string, days: string) => (isUntilExpiry(days) ? `${start}<days>` : match)
        )
        .replaceAll(/(localhost(?::|%3A))(\d+)/g, (match, host: string, port: string) =>
            localPorts.has(Number(port)) ? `${host}<port>` : match
        )
        .replaceAll(string(version), "<version>");
}

const sign = (algorithm: string, key: string, text: string) => createHmac(algorithm, key).update(text);

/** Encodes the signs that encodeURIComponent keeps as well. */
const encode = (text: string) =>
    encodeURIComponent(text).replaceAll(/[!*'()]/g, (sign) => `%${sign.charCodeAt(0).toString(16).toUpperCase()}`);

/** The signature that each service expects. The secret in every recorded configuration is `secret`. */
const signatures = new Map<string, (request: OutboundRequest) => string>([
    [
        "dysmsapi.aliyuncs.com",
        ({ body }) => {
            const parameters = [...new URLSearchParams(body)].filter(([name]) => name !== "Signature");
            const sorted = parameters.sort(([a], [b]) => (a < b ? -1 : 1));
            const query = sorted.map(([name, value]) => `${encode(name)}=${encode(value)}`).join("&");
            return sign("sha1", "secret&", `POST&%2F&${encodeURIComponent(query)}`).digest("base64");
        },
    ],
    [
        "dingding.test",
        ({ url }) => {
            const time = new URL(url).searchParams.get("timestamp");
            return sign("sha256", "secret", `${time}\nsecret`).digest("base64");
        },
    ],
    [
        "nextcloud.test",
        ({ headers, body }) => {
            const { message } = record(JSON.parse(body));
            return sign("sha256", "secret", `${headers["x-nextcloud-talk-bot-random"]}${string(message)}`).digest(
                "hex"
            );
        },
    ],
]);

/** Replaces a correct signature and the random values. */
function withoutRandom(request: OutboundRequest) {
    const signature = signatures.get(new URL(request.url).host)?.(request);
    const hide = (text: string) => {
        const hidden = text
            .replace(/(random_id=)\d+/, "$1<random>")
            .replace(/(SignatureNonce=)0\.\d+(?:e-\d+)?(?=&)/, "$1<random>")
            // FlashDuty gets a random key only without a monitor, and then this name.
            .replace(
                /("alert_key": ?")(?!undefined"|null")[\da-z]+(?=".*"check": ?"https:\/\/flashcat\.cloud")/,
                "$1<random>"
            )
            .replace(/(\/send\/m\.room\.message\/)(?:[\w-]|%2B|%2F){20}(?![\w%-])/, "$1<random>");
        return signature === undefined
            ? hidden
            : hidden.replaceAll(signature, "<signature>").replaceAll(encodeURIComponent(signature), "<signature>");
    };
    const headers = Object.entries(request.headers).map(([name, value]): [string, string] => [
        name,
        name === "x-nextcloud-talk-bot-random" ? value.replace(/^[\da-f]{64}$/, "<random>") : hide(value),
    ]);
    return {
        method: request.method,
        url: hide(request.url),
        headers: Object.fromEntries(headers),
        body: hide(request.body),
    };
}

function readBody({ body, headers }: OutboundRequest, since: number) {
    const boundary = headers["content-type"]?.match(/boundary=(\S+)/)?.[1];
    if (boundary) {
        return stable(body.replaceAll(boundary, "<boundary>"), since).split("\r\n");
    }
    if (headers["content-type"]?.includes("json") && /^\s*[[{]/.test(body)) {
        const parsed: unknown = JSON.parse(stable(body, since));
        return parsed;
    }
    return stable(body, since);
}

const transport = new Set(["accept-encoding", "connection", "host", "proxy-connection", "content-length"]);

/** What requests look like to the service. They were sent after `since`. */
export const shapes = (requests: Array<OutboundRequest>, since: number) =>
    requests.map(withoutRandom).map((request) => {
        const headers = Object.entries(request.headers)
            .filter(([name]) => !transport.has(name))
            .map(([name, value]): [string, string] => [
                name,
                stable(value, since).replace(/boundary=\S+/, "boundary=<boundary>"),
            ]);
        return {
            request: `${request.method} ${stable(request.url, since)}`,
            headers: Object.fromEntries(headers),
            ...(request.body && { body: readBody(request, since) }),
        };
    });

/** The order of requests that a provider sends at the same time says nothing. */
export const inFixedOrder = (requests: Array<OutboundRequest>) =>
    [...requests].sort((a, b) => (a.url + a.body < b.url + b.body ? -1 : 1));

export const defaultAnswer = () => Response.json({ ok: true, success: true, code: 200 });

/** The notification for a name in `httpProviders`. */
export const notificationOf = (name: string, config: Fields) => ({
    name: "Contract",
    type: name.split("/")[0],
    ...config,
});

/** What the registry of domains answers: `example.com` expires in 5 days. */
export const domainAnswers = new Map<string, () => Response | Promise<Response>>([
    ["https://data.iana.org/rdap/dns.json", () => Response.json({ services: [[["com"], ["https://rdap.test/"]]] })],
    [
        "https://rdap.test/domain/example.com",
        () => {
            const eventDate = new Date(Date.now() + 5.5 * 86_400_000).toISOString();
            return Response.json({ events: [{ eventAction: "expiration", eventDate }] });
        },
    ],
    ["http://example.com/", () => new Response("ok")],
]);

/**
 * Replaces the text of an engine error: a provider read a reply in a form that it did not expect. It is a bug that the
 * user sees this text instead of a clear message; fix it with the rewrite of each provider. The text names variables,
 * and the compiled binary has other names than the source.
 */
export const withoutEngineError = (text: string) =>
    text.replace(
        /^(?:\S+ is not a function\. \(In '.+', '.+' is undefined\)|undefined is not an object \(evaluating '.+'\)|\S+ is not an Object\. \(evaluating '.+'\))$/,
        "<unclear error of the engine>"
    );

/**
 * The recordings of a test file, by the names of its tests. `bun test` would write a missing recording and keep one
 * that no test uses, so that a rewrite could record its own behaviour. Here both fail, unless `IGLO_RECORD=1` is set.
 */
export function recordings(file: string) {
    const snapshots = path.join(path.dirname(file), "__snapshots__", `${path.basename(file)}.snap`);
    const text = fs.existsSync(snapshots) ? fs.readFileSync(snapshots, "utf8") : "";
    const recorded = [...text.matchAll(/^exports\[`(.+) 1`\] = /gm)].map(([, name]) => name);
    const isRecording = process.env.IGLO_RECORD === "1";
    const command = `bun test ${path.relative(projectRoot, file)} -u`;
    const onPurpose = `If that is on purpose, run ${command} and review the diff.`;
    const names: Array<string> = [];
    const namesWithMessages: Array<string> = [];
    const partsOf = (name: string) =>
        recorded.flatMap((other) => (other.startsWith(`${name}: `) ? [other.slice(name.length + 2)] : []));
    const isUsed = (name: string) =>
        names.includes(name) || namesWithMessages.some((other) => name.startsWith(`${other}: `));
    const requireRecording = (what: string, exists: boolean) => {
        if (!isRecording && !exists) {
            throw new Error(`No recording of ${what}. To make one, run IGLO_RECORD=1 ${command}`);
        }
    };
    return {
        /** Adds a test to `group`, the name of the `describe` around it. It returns the value to compare. */
        test<T>(group: string, name: string, read: () => Promise<T>) {
            names.push(`${group} ${name}`);
            test(name, async () => {
                const value = await read();
                requireRecording(name, recorded.includes(`${group} ${name}`));
                expect(value, `${name} differs from its recording. ${onPurpose}`).toMatchSnapshot();
            });
        },
        /** Like `test`, for several messages. Each has its own recording, so that a failure names the message. */
        testMessages<T>(group: string, name: string, read: () => Promise<Record<string, T>>) {
            namesWithMessages.push(`${group} ${name}`);
            test(name, async () => {
                const messages = Object.entries(await read());
                const parts = partsOf(`${group} ${name}`);
                for (const [message] of messages) {
                    requireRecording(`the message "${message}" of ${name}`, parts.includes(message));
                }
                for (const [message, value] of messages) {
                    const label = `The message "${message}" of ${name} differs from its recording. ${onPurpose}`;
                    expect(value, label).toMatchSnapshot(message);
                }
                if (!isRecording) {
                    expect(parts.sort(), "messages with a recording").toEqual(
                        messages.map(([message]) => message).sort()
                    );
                }
            });
        },
        /** Call it after all other tests of the file. */
        testNames() {
            test.skipIf(isRecording)("every recording belongs to a test", () => {
                expect(recorded.filter((name) => !isUsed(name))).toEqual([]);
            });
        },
    };
}
