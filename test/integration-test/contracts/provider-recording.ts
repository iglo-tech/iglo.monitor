import type { Fields } from "./harness";
import type { OutboundRequest } from "./outbound-stub";

/** Replaces what is different in every run, but keeps its format visible. */
export function stable(text: string) {
    return text
        .replaceAll(/\d{4}-\d\d-\d\dT\d\d(:|%3A)\d\d\1\d\d\.\d{3}Z/g, "<ISO time>")
        .replaceAll(/\d{4}-\d\d-\d\d( |\+|%20)\d\d(:|%3A)\d\d\2\d\d\.\d{3}/g, "<UTC time>")
        .replaceAll(/\d{4}-\d\d-\d\d( |\+|%20)\d\d(:|%3A)\d\d\2\d\d/g, "<local time>")
        .replaceAll(/("duration": ?)\d+(?=, ?"retries")/g, '$1"<duration>"')
        .replaceAll(/("Downtime Duration", ?"value": ?")\d+s(?=")/g, "$1<duration>")
        .replace(/(random_id=)\d+/, "$1<random>")
        .replaceAll(/\b1[789]\d{11}\b/g, "<milliseconds>")
        .replaceAll(/\b1[789]\d{8}\b/g, (seconds) => {
            const hours = Math.round((Number(seconds) * 1000 - Date.now()) / 3_600_000);
            return hours === 0 ? "<seconds>" : `<seconds, ${hours} h off>`;
        })
        .replaceAll(/\b20\d{6}\b/g, "<date>")
        .replace(/(\/send\/m\.room\.message\/).+/, "$1<random>")
        .replace(/(SignatureNonce=)[\d.e-]+/, "$1<random>")
        .replace(/("alert_key": ?")(?!1")\w+/, "$1<random>")
        .replace(/((?:Signature|sign)=)[^&]+/, "$1<signature>")
        .replaceAll(/(will(\+|%20| )expire\2in\2)\d{4,}/g, "$1<days>")
        .replaceAll(/(localhost(?::|%3A))\d+/g, "$1<port>")
        .replaceAll(/iglo\.monitor\/\d+\.\d+\.\d+[\w.-]*/g, "iglo.monitor/<version>");
}

function readBody({ body, headers }: OutboundRequest) {
    const boundary = headers["content-type"]?.match(/boundary=(\S+)/)?.[1];
    if (boundary) {
        return stable(body.replaceAll(boundary, "<boundary>")).split("\r\n");
    }
    if (headers["content-type"]?.includes("json") && /^\s*[[{]/.test(body)) {
        const parsed: unknown = JSON.parse(stable(body));
        return parsed;
    }
    return stable(body);
}

/** What a request looks like to the service. */
export function shape(request: OutboundRequest) {
    const transport = new Set(["accept-encoding", "connection", "host", "proxy-connection", "content-length"]);
    const random = new Set(["x-nextcloud-talk-bot-random", "x-nextcloud-talk-bot-signature"]);
    const headers = Object.entries(request.headers)
        .filter(([name]) => !transport.has(name))
        .map(([name, value]): [string, string] => [
            name,
            random.has(name) ? "<random>" : stable(value).replace(/boundary=\S+/, "boundary=<boundary>"),
        ]);
    return {
        request: `${request.method} ${stable(request.url)}`,
        headers: Object.fromEntries(headers),
        ...(request.body && { body: readBody(request) }),
    };
}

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
