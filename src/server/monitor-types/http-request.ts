/** The requests of the HTTP monitors: the way they take, their login, one time limit, and the certificate of the page. */
import type { Socket } from "node:net";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import { CheckError, checkError } from "@/server/connection-error";
import httpClient from "@/server/http-client";
import type { HttpClientOptions } from "@/server/http-client";
import { encodeBase64 } from "@/server/http-utils";
import type { CheckFailed } from "@/server/monitor-types/check";
import { attempt, failed } from "@/server/monitor-types/connection";
import { getOAuthClientCredentialsToken } from "@/server/oauth-client-credentials";
import type { OAuthAccessToken } from "@/server/oauth-client-credentials";
import { describeProxyFailure, openProxyTunnel } from "@/server/proxy-tunnel";
import { buildProxyFetchOption, resolveCoreHttpProxy } from "@/server/proxy-validation";
import type { ProxyDefinition } from "@/server/proxy-validation";
import { log } from "@/server/logger";

type ProxyStore = Parameters<typeof resolveCoreHttpProxy>[0];
type ProxyInUse = ProxyDefinition | null;

/** What a running monitor keeps from its requests, also so that an error can hide it. */
export interface RequestMemory {
    oauthAccessToken?: OAuthAccessToken;
    proxyInUse?: ProxyInUse;
}

export interface LoginSettings {
    readonly name: string;
    readonly auth_method?: string | null;
    readonly basic_auth_user?: string | null;
    readonly basic_auth_pass?: string | null;
    readonly bearer_token?: string | null;
    readonly oauth_token_url: string;
    readonly oauth_client_id: string;
    readonly oauth_client_secret: string;
    readonly oauth_scopes?: string | null;
    readonly oauth_audience?: string | null;
    readonly oauth_auth_method?: string;
}

export interface TransportSettings {
    readonly type: string;
    readonly auth_method?: string | null;
    readonly ipFamily?: string | null;
    readonly proxy_id?: number | null;
    readonly user_id: number;
    getIgnoreTls(): boolean;
}

/** The parts of the request options that say which way a request takes. */
export type Transport = Pick<HttpClientOptions, "proxy" | "rejectUnauthorized">;

const UNSUPPORTED_LOGINS = new Map([
    ["ntlm", "NTLM"],
    ["mtls", "mTLS"],
]);

const refused = (error: CheckError) => Effect.fail(failed(error));

/** Refuses what `fetch` cannot do, and finds the proxy, which is kept in `memory`. */
export const transportFor = Effect.fnUntraced(function* (
    settings: TransportSettings,
    memory: RequestMemory,
    store: ProxyStore
) {
    const login = UNSUPPORTED_LOGINS.get(settings.auth_method ?? "");
    if (login !== undefined) {
        return yield* refused(
            new CheckError(`${login} monitor authentication is not supported by the Bun fetch HTTP client`)
        );
    }
    if (settings.ipFamily === "ipv4" || settings.ipFamily === "ipv6") {
        return yield* refused(
            new CheckError("Forced IP family selection is not supported by the Bun fetch HTTP client")
        );
    }
    const proxy = yield* resolveCoreHttpProxy(
        store,
        settings.type,
        settings.proxy_id,
        settings.user_id,
        settings.getIgnoreTls()
    ).pipe(Effect.mapError(({ cause }) => failed(cause)));
    memory.proxyInUse = proxy;
    const transport: Transport = {
        ...(proxy && { proxy: buildProxyFetchOption(proxy) }),
        ...(settings.getIgnoreTls() && { rejectUnauthorized: false }),
    };
    return transport;
});

/** Asks for a new token, which is kept in `memory`. */
const newToken = Effect.fnUntraced(function* (
    settings: LoginSettings,
    memory: RequestMemory,
    timeoutMs: number,
    { proxy }: Transport
) {
    // The global logger, because `monitor-http.ts` runs this outside the runtime of the server.
    const note = (message: string) => Effect.sync(() => log.debug("monitor", `[${settings.name}] ${message}`));
    yield* note("The oauth access-token undefined or expired. Requesting a new token");
    const token: OAuthAccessToken = yield* getOAuthClientCredentialsToken(
        settings.oauth_token_url,
        settings.oauth_client_id,
        settings.oauth_client_secret,
        settings.oauth_scopes,
        settings.oauth_audience,
        settings.oauth_auth_method,
        timeoutMs,
        proxy
    );
    memory.oauthAccessToken = token;
    yield* note(
        token.expires_at
            ? `Obtained oauth access-token. Expires at ${new Date(token.expires_at * 1000).toString()}`
            : "Obtained oauth access-token. Time until expiry was not provided"
    );
    return token;
});

const tokenHeader = ({ token_type, access_token }: OAuthAccessToken) => ({
    Authorization: `${String(token_type)} ${access_token}`,
});

/** Fails if `deadline` has passed, and otherwise gives the milliseconds until then. */
export const remainingUntil = (deadline: number, message: string): Effect.Effect<number, CheckFailed> =>
    Effect.flatMap(Clock.currentTimeMillis, (now) =>
        now < deadline ? Effect.succeed(deadline - now) : refused(new CheckError(message))
    );

/** The `Authorization` header of the login that the monitor has, if it has one. */
export const authorization = Effect.fnUntraced(function* (
    settings: LoginSettings,
    memory: RequestMemory,
    transport: Transport,
    deadline: number
) {
    const headers: Record<string, string> = {};
    if (settings.auth_method === "basic") {
        headers.Authorization = `Basic ${encodeBase64(settings.basic_auth_user, settings.basic_auth_pass)}`;
    } else if (settings.auth_method === "bearer") {
        headers.Authorization = `Bearer ${String(settings.bearer_token)}`;
    } else if (settings.auth_method === "oauth2-cc") {
        const held = memory.oauthAccessToken;
        const now = yield* Clock.currentTimeMillis;
        // A token that does not say when it ends is used for good.
        // An end that is no date, such as one far out of range, is never reached.
        const ended = held?.expires_at !== undefined && new Date((held.expires_at ?? 0) * 1000).getTime() <= now;
        const token =
            held !== undefined && !ended
                ? held
                : yield* remainingUntil(deadline, "HTTP monitor timed out").pipe(
                      Effect.flatMap((timeoutMs) => newToken(settings, memory, timeoutMs, transport)),
                      Effect.mapError((failure) => failed(checkError`The oauth config is invalid. ${failure.cause}`))
                  );
        return tokenHeader(token);
    }
    return headers;
});

const statusOf = (failure: CheckFailed) => (failure.cause as { response?: { status?: number } }).response?.status;

/** Sends the request once. A proxy that failed is named in the error. */
const sendOnce = (options: HttpClientOptions) =>
    attempt((interruption) => httpClient.request({ ...options, interruption })).pipe(
        Effect.mapError((failure) => (options.proxy ? failed(describeProxyFailure(failure.cause)) : failure))
    );

/**
 * Sends the request. A target that refuses a token gets a new one, once, within the time that is left until
 * `deadline`.
 */
export const sendRequest = (
    settings: LoginSettings,
    memory: RequestMemory,
    options: HttpClientOptions,
    deadline: number
) =>
    attempt((interruption) => httpClient.request({ ...options, interruption })).pipe(
        Effect.catch((error) => {
            if (settings.auth_method !== "oauth2-cc" || statusOf(error) !== 401) {
                return Effect.fail(options.proxy ? failed(describeProxyFailure(error.cause)) : error);
            }
            return Effect.gen(function* () {
                const forToken = yield* remainingUntil(
                    deadline,
                    "HTTP monitor timed out while refreshing OAuth credentials"
                );
                const token = yield* newToken(settings, memory, forToken, options);
                const timeout = yield* remainingUntil(
                    deadline,
                    "HTTP monitor timed out after refreshing OAuth credentials"
                );
                return yield* sendOnce({ ...options, headers: { ...options.headers, ...tokenHeader(token) }, timeout });
            });
        })
    );

/** The certificate of the page, or null. A tunnel that fails must not lead to a direct connection. */
export const readCertificate = Effect.fnUntraced(function* (
    memory: RequestMemory,
    { hostname, port }: URL,
    deadline: number
) {
    const { inspectRemoteCertificate } = yield* attempt(() => import("@/server/tls-cert"));
    const targetPort = port ? Number(port) : 443;
    const proxy = memory.proxyInUse;
    let tunnel: Socket | undefined;
    if (proxy) {
        const forTunnel = deadline - (yield* Clock.currentTimeMillis);
        tunnel = yield* openProxyTunnel(proxy, `${hostname}:${targetPort}`, forTunnel).pipe(
            Effect.mapError(({ cause }) => failed(cause))
        );
    }
    const left = Math.max(1, deadline - (yield* Clock.currentTimeMillis));
    return yield* attempt((signal) => inspectRemoteCertificate(hostname, targetPort, left, tunnel, signal));
}, Effect.scoped);
