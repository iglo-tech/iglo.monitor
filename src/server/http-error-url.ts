const HTTP_URL = /https?:\/\/[^\s"<>`\\]+/gi;
const URL_PARTS = /^(https?:\/\/)([^/?#]+)([^?#]*)/i;

function redactPath(path: string, host: string) {
    if (host === "hooks.slack.com" || host === "hooks.slack-gov.com") {
        return path.replace(/^\/services\/(?:[^/]+\/){2}[^/]+/, "/services/[redacted]");
    }
    if (host === "api.telegram.org" || host === "tapi.bale.ai") {
        return path.replace(/\/bot[^/]+(?=\/|$)/, "/bot[redacted]");
    }
    if (host === "push.spug.cc") {
        return path.replace(/^\/send\/[^/]+/, "/send/[redacted]");
    }
    if (host === "rest.gtx-messaging.net") {
        return path.replace(/^\/smsc\/sendsms\/[^/]+/, "/smsc/sendsms/[redacted]");
    }
    return path
        .replace(/\/bot\d+(?::|%3a)[\w-]+(?=\/|$)/i, "/bot[redacted]")
        .replace(/(\/api\/(?:v\d+\/)?webhooks\/\d+\/)[^/]+/i, "$1[redacted]")
        .replace(/(\/apps\/spreed\/api\/v\d+\/bot\/)[^/]+/i, "$1[redacted]");
}

function redactHttpUrls(text: string): string {
    return text.replace(HTTP_URL, (candidate) => {
        const url = candidate.replace(/[),.;!']+$/, "");
        const parts = URL_PARTS.exec(url);
        if (!parts) {
            return candidate;
        }
        const [, scheme, authority, path] = parts;
        const hostAndPort = authority.slice(authority.lastIndexOf("@") + 1);
        const host =
            URL.parse(scheme + hostAndPort)
                ?.hostname.toLowerCase()
                .replace(/\.$/, "") ?? "";
        return scheme + hostAndPort + redactPath(path, host) + candidate.slice(url.length);
    });
}

export function redactHttpErrorUrls(error: Error): Error {
    error.message = redactHttpUrls(error.message);
    if (typeof error.stack === "string") {
        error.stack = redactHttpUrls(error.stack);
    }
    if ("path" in error && typeof error.path === "string") {
        error.path = redactHttpUrls(error.path);
    }
    return error;
}
