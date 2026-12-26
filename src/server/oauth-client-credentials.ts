import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { CheckError, checkError, describeConnectionError, secretsOfAddress } from "@/server/connection-error";
import { redactHttpErrorUrls } from "@/server/http-error-url";
import { checkFailed } from "@/server/monitor-types/check";
import { describeProxyFailure } from "@/server/proxy-tunnel";

const DEFAULT_TIMEOUT_MS = 10_000;

/** The answer of the token endpoint, with everything else that it said. */
export interface OAuthAccessToken {
    readonly access_token: string;
    readonly token_type?: unknown;
    /** Seconds since 1970, if the endpoint says how long the token lasts. It can also send `null` here itself. */
    readonly expires_at?: number | null;
}

const parseJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));

const formValue = (value: unknown) => encodeURIComponent(String(value)).replaceAll("%20", "+");

function normalizeTimeout(timeout: unknown) {
    const value = Number(timeout);
    return Number.isFinite(value) && value > 0 ? Math.ceil(value) : DEFAULT_TIMEOUT_MS;
}

/** What the endpoint says is wrong, in the form of the standard. */
function oauthError(answer: unknown) {
    if (typeof answer !== "object" || answer === null || !("error" in answer) || !answer.error) {
        return undefined;
    }
    const description = "error_description" in answer ? answer.error_description : undefined;
    return `${String(answer.error)}${description ? ` (${String(description)})` : ""}`;
}

/** Sends the form, and reads the answer within the time. */
const send = (url: URL, init: BunFetchRequestInit, timeoutMs: number) =>
    Effect.suspend(() => {
        const timeout = AbortSignal.timeout(timeoutMs);
        return Effect.tryPromise({
            try: async (interruption) => {
                const response = await fetch(url, { ...init, signal: AbortSignal.any([timeout, interruption]) });
                return { status: response.status, statusText: response.statusText, body: await response.text() };
            },
            catch: (error) => {
                const described = init.proxy ? describeProxyFailure(error) : error;
                const redacted = redactHttpErrorUrls(
                    Error.isError(described) ? described : new Error(String(described)),
                    true
                );
                const failure = timeout.aborted
                    ? checkError`OAuth token request timed out after ${timeoutMs}ms`
                    : checkError`OAuth token request failed: ${redacted}`;
                failure.cause = redacted;
                return checkFailed(failure);
            },
        });
    });

/** Requests an OAuth 2.0 client-credentials access token. */
export const getOAuthClientCredentialsToken = Effect.fnUntraced(function* (
    tokenEndpoint: unknown,
    clientId: unknown,
    clientSecret: unknown,
    scope?: unknown,
    audience?: unknown,
    authMethod: unknown = "client_secret_basic",
    timeout: unknown = DEFAULT_TIMEOUT_MS,
    proxy?: BunFetchRequestInit["proxy"]
) {
    if (typeof clientId !== "string" || !clientId) {
        return yield* checkFailed(new CheckError("OAuth client ID must be a non-empty string"));
    }
    if (typeof clientSecret !== "string") {
        return yield* checkFailed(new CheckError("OAuth client secret must be a string"));
    }
    const url = URL.parse(String(tokenEndpoint));
    if (url === null || (url.protocol !== "http:" && url.protocol !== "https:")) {
        return yield* checkFailed(new CheckError("OAuth token endpoint must be an absolute HTTP(S) URL"));
    }

    const form = new URLSearchParams({ grant_type: "client_credentials" });
    if (scope) {
        form.set("scope", String(scope));
    }
    if (audience) {
        form.set("audience", String(audience));
    }
    const headers: Record<string, string> = {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
    };
    if (authMethod === "client_secret_basic") {
        const login = `${formValue(clientId)}:${formValue(clientSecret)}`;
        headers.Authorization = `Basic ${Buffer.from(login).toString("base64")}`;
    } else if (authMethod === "client_secret_post") {
        form.set("client_id", clientId);
        form.set("client_secret", clientSecret);
    } else {
        return yield* checkFailed(checkError`Unsupported OAuth client authentication method: ${authMethod}`);
    }

    const { status, statusText, body } = yield* send(
        url,
        { method: "POST", headers, body: form, redirect: "manual", proxy },
        normalizeTimeout(timeout)
    );
    const token = Option.getOrUndefined(parseJson(body));
    const error = oauthError(token);
    if (error !== undefined) {
        const secrets = secretsOfAddress(tokenEndpoint);
        secrets.addSetting(clientSecret, "", true);
        return yield* checkFailed(
            new CheckError(describeConnectionError({ message: error, code: `HTTP ${status}` }, secrets, url.host))
        );
    }
    if (status !== 200) {
        return yield* checkFailed(checkError`expected 200 OK, got: ${status} ${statusText}`);
    }
    if (typeof token !== "object" || token === null) {
        return yield* checkFailed(new CheckError("OAuth token endpoint returned a non-JSON response"));
    }
    if (!("access_token" in token) || typeof token.access_token !== "string" || !token.access_token) {
        return yield* checkFailed(new CheckError("OAuth token response did not include an access_token"));
    }
    const { access_token } = token;
    if (!("expires_in" in token)) {
        return { ...token, access_token } satisfies OAuthAccessToken;
    }
    const expiresIn = Number(token.expires_in);
    if (!Number.isFinite(expiresIn) || expiresIn < 0) {
        return yield* checkFailed(new CheckError("OAuth token response has an invalid expires_in value"));
    }
    return {
        ...token,
        access_token,
        expires_at: Math.floor(Date.now() / 1000) + Math.floor(expiresIn),
    } satisfies OAuthAccessToken;
});
