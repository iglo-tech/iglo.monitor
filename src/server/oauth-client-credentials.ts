import { CheckError, checkError, describeConnectionError, secretsOfAddress } from "@/server/connection-error";
import { redactHttpErrorUrls } from "@/server/http-error-url";
import { describeProxyFailure } from "@/server/proxy-tunnel";

const DEFAULT_TIMEOUT_MS = 10_000;

function formValue(value) {
    return encodeURIComponent(String(value)).replace(/%20/g, "+");
}

function normalizeTimeout(timeout) {
    const value = Number(timeout);
    return Number.isFinite(value) && value > 0 ? Math.ceil(value) : DEFAULT_TIMEOUT_MS;
}

function tokenEndpointUrl(tokenEndpoint) {
    try {
        const url = new URL(tokenEndpoint);
        if (url.protocol === "http:" || url.protocol === "https:") {
            return url;
        }
    } catch {
        // Use the same safe error for malformed and unsupported URLs.
    }

    throw new CheckError("OAuth token endpoint must be an absolute HTTP(S) URL");
}

function parseJson(body) {
    try {
        return JSON.parse(body);
    } catch {
        return undefined;
    }
}

function oauthError(body) {
    const json = parseJson(body);
    if (!json?.error) {
        return undefined;
    }

    return `${json.error}${json.error_description ? ` (${json.error_description})` : ""}`;
}

/**
 * Requests an OAuth 2.0 client-credentials access token.
 * @returns {Promise<object>} The token response with expires_at when expires_in is present.
 */
export async function getOAuthClientCredentialsToken(
    tokenEndpoint,
    clientId,
    clientSecret,
    scope,
    audience,
    authMethod = "client_secret_basic",
    timeout = DEFAULT_TIMEOUT_MS,
    proxy?: BunFetchRequestInit["proxy"],
    interruption?: AbortSignal
) {
    if (typeof clientId !== "string" || !clientId) {
        throw new CheckError("OAuth client ID must be a non-empty string");
    }
    if (typeof clientSecret !== "string") {
        throw new CheckError("OAuth client secret must be a string");
    }

    const url = tokenEndpointUrl(tokenEndpoint);
    const timeoutMs = normalizeTimeout(timeout);
    const form = new URLSearchParams({ grant_type: "client_credentials" });

    if (scope) {
        form.set("scope", scope);
    }
    if (audience) {
        form.set("audience", audience);
    }

    const headers: Record<string, string> = {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
    };

    if (authMethod === "client_secret_basic") {
        headers.Authorization = `Basic ${Buffer.from(`${formValue(clientId)}:${formValue(clientSecret)}`).toString("base64")}`;
    } else if (authMethod === "client_secret_post") {
        form.set("client_id", clientId);
        form.set("client_secret", clientSecret);
    } else {
        throw checkError`Unsupported OAuth client authentication method: ${authMethod}`;
    }

    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    let body;
    try {
        response = await fetch(url, {
            method: "POST",
            headers,
            body: form,
            redirect: "manual",
            signal: interruption ? AbortSignal.any([controller.signal, interruption]) : controller.signal,
            proxy,
        });
        body = await response.text();
    } catch (error) {
        const redacted = redactHttpErrorUrls(proxy ? describeProxyFailure(error) : error, true);
        const failure = controller.signal.aborted
            ? checkError`OAuth token request timed out after ${timeoutMs}ms`
            : checkError`OAuth token request failed: ${redacted}`;
        failure.cause = redacted;
        throw failure;
    } finally {
        clearTimeout(timeoutId);
    }

    const error = oauthError(body);
    if (error) {
        const secrets = secretsOfAddress(tokenEndpoint);
        secrets.addSetting(clientSecret, "", true);
        throw new CheckError(
            describeConnectionError({ message: error, code: `HTTP ${response.status}` }, secrets, url.host)
        );
    }
    if (response.status !== 200) {
        throw checkError`expected 200 OK, got: ${response.status} ${response.statusText}`;
    }

    const token = parseJson(body);
    if (!token || typeof token !== "object") {
        throw new CheckError("OAuth token endpoint returned a non-JSON response");
    }
    if (typeof token.access_token !== "string" || !token.access_token) {
        throw new CheckError("OAuth token response did not include an access_token");
    }

    if (token.expires_in === undefined) {
        return token;
    }

    const expiresIn = Number(token.expires_in);
    if (!Number.isFinite(expiresIn) || expiresIn < 0) {
        throw new CheckError("OAuth token response has an invalid expires_in value");
    }

    return {
        ...token,
        expires_at: Math.floor(Date.now() / 1000) + Math.floor(expiresIn),
    };
}
