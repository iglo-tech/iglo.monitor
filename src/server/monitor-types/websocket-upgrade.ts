import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { UP } from "@/constants";
import { CheckError, checkError } from "@/server/connection-error";
import { checkStatusCode } from "@/server/http-utils";
import { checkFailed } from "@/server/monitor-types/check";
import type { MonitorCheck, TypeMemory } from "@/server/monitor-types/check";
import { attempt, withConnection } from "@/server/monitor-types/connection";
import { pending } from "@/server/monitor-types/pending";
import { getOAuthClientCredentialsToken } from "@/server/oauth-client-credentials";

/** Names of the close codes, see https://www.iana.org/assignments/websocket/websocket.xml#close-code-number */
const CLOSE_CODES = new Map<unknown, string>([
    [1002, "Protocol error"],
    [1003, "Unsupported Data"],
    [1005, "No Status Received"],
    [1006, "Abnormal Closure"],
    [1007, "Invalid frame payload data"],
    [1008, "Policy Violation"],
    [1009, "Message Too Big"],
    [1010, "Mandatory Extension Missing"],
    [1011, "Internal Error"],
    [1012, "Service Restart"],
    [1013, "Try Again Later"],
    [1014, "Bad Gateway"],
    [1015, "TLS Handshake Failed"],
    [3000, "Unauthorized"],
    [3003, "Forbidden"],
    [3008, "Timeout"],
]);

const NO_REASON = "WebSocket error";
const TIMED_OUT = 3008;

/** Any value, because an imported database can hold anything. */
const WebSocketSettings = Schema.Struct({
    url: Schema.Unknown,
    timeout: Schema.Number,
    accepted_statuscodes_json: Schema.Unknown,
    headers: Schema.Unknown,
    auth_method: Schema.Unknown,
    basic_auth_user: Schema.Unknown,
    basic_auth_pass: Schema.Unknown,
    bearer_token: Schema.Unknown,
    oauth_token_url: Schema.Unknown,
    oauth_client_id: Schema.Unknown,
    oauth_client_secret: Schema.Unknown,
    oauth_scopes: Schema.Unknown,
    oauth_audience: Schema.Unknown,
    oauth_auth_method: Schema.Unknown,
    ws_subprotocol: Schema.Unknown,
    ws_ignore_sec_websocket_accept_header: Schema.Boolean,
});
type WebSocketSettings = typeof WebSocketSettings.Type;

/** What the server said: a message and, if the connection got that far, a close code. */
interface Answer {
    readonly message: string;
    readonly code: unknown;
}

const Headers = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Json));
const decodeHeaders = Schema.decodeUnknownOption(Headers);

/** The headers that the owner has set. A text that is not a JSON object counts as none. */
function ownHeaders(stored: unknown): Record<string, Schema.Json> {
    return stored ? { ...Option.getOrElse(decodeHeaders(String(stored)), () => ({})) } : {};
}

/** What the handshake is started with. */
interface HandshakeOptions {
    readonly handshakeTimeout: number;
    readonly headers: Readonly<Record<string, Schema.Json>>;
}

/** What an error or a failed start says about itself. */
function answerOf(thrown: unknown): Answer {
    const isObject = typeof thrown === "object" && thrown !== null;
    const message = isObject && "message" in thrown && typeof thrown.message === "string" ? thrown.message : "";
    return { message: message || NO_REASON, code: isObject && "code" in thrown ? thrown.code : undefined };
}

/** The options of the handshake. An OAuth token is asked for when the one of the check before has expired. */
export const webSocketOptions = Effect.fnUntraced(function* (settings: WebSocketSettings, memory: TypeMemory) {
    const handshakeTimeout = settings.timeout * 1000;
    const headers = ownHeaders(settings.headers);

    if (settings.auth_method === "basic") {
        if (settings.basic_auth_user || settings.basic_auth_pass) {
            const login = `${String(settings.basic_auth_user ?? "")}:${String(settings.basic_auth_pass ?? "")}`;
            headers.Authorization = `Basic ${Buffer.from(login).toString("base64")}`;
        }
    } else if (settings.auth_method === "bearer") {
        if (settings.bearer_token) {
            headers.Authorization = `Bearer ${String(settings.bearer_token)}`;
        }
    } else if (settings.auth_method === "oauth2-cc") {
        if (new Date((memory.oauthAccessToken?.expires_at ?? 0) * 1000) <= new Date()) {
            memory.oauthAccessToken = yield* attempt((signal) =>
                getOAuthClientCredentialsToken(
                    settings.oauth_token_url,
                    settings.oauth_client_id,
                    settings.oauth_client_secret,
                    settings.oauth_scopes ?? undefined,
                    settings.oauth_audience ?? undefined,
                    // A stored null or empty text is refused. Only a monitor without the setting gets the default.
                    settings.oauth_auth_method === undefined ? undefined : String(settings.oauth_auth_method),
                    handshakeTimeout,
                    undefined,
                    signal
                )
            );
        }
        const token = memory.oauthAccessToken;
        headers.Authorization = `${String(token?.token_type)} ${String(token?.access_token)}`;
    } else if (settings.auth_method === "mtls") {
        return yield* checkFailed(
            new CheckError("mTLS WebSocket authentication is not supported by the Bun WebSocket client")
        );
    }

    return { handshakeTimeout, headers };
});

/** Starts the handshake. `answer` settles with the first thing that says how it went. */
function connect(url: string, settings: WebSocketSettings, options: HandshakeOptions) {
    const { outcome, succeed } = pending<Answer>();
    const protocols = settings.ws_subprotocol
        ? String(settings.ws_subprotocol).replaceAll(/\s/g, "").split(",")
        : undefined;
    // Bun can also cut a connection, which the type of the web cannot.
    let socket: (WebSocket & { terminate(): void }) | undefined;
    try {
        // Bun takes its options as the third argument, which the type of the web does not have.
        socket = Reflect.construct(WebSocket, [url, protocols, options]);
    } catch (error) {
        succeed(answerOf(error));
    }

    socket?.addEventListener("open", () => socket.close(1000));
    socket?.addEventListener("error", (event) => {
        const answer = answerOf(("error" in event && event.error) || event);
        const isMissingAccept =
            answer.message === "Invalid Sec-WebSocket-Accept header" ||
            /missing websocket accept header/i.test(answer.message);
        if (settings.ws_ignore_sec_websocket_accept_header && isMissingAccept) {
            succeed({ message: "1000 - OK", code: 1000 });
            return;
        }
        succeed(answer);
    });
    socket?.addEventListener("close", (event) => {
        succeed({ message: event.wasClean ? `${event.code} - OK` : event.reason, code: event.code });
    });
    return { socket, outcome };
}

/** Upgrades a connection to a WebSocket and closes it again. */
export const webSocketCheck: MonitorCheck<WebSocketSettings> = {
    config: WebSocketSettings,
    check: Effect.fnUntraced(function* (settings, memory) {
        const url = String(settings.url);
        if (!URL.parse(url)?.host) {
            return yield* checkFailed(new CheckError("Invalid WebSocket URL"));
        }
        const options = yield* webSocketOptions(settings, memory);
        const { message, code } = yield* withConnection(
            {
                name: "WebSocket",
                open: Effect.sync(() => connect(url, settings, options)),
                cut: ({ socket }) => socket?.terminate(),
            },
            options.handshakeTimeout,
            ({ outcome }) =>
                outcome.pipe(
                    Effect.timeoutOrElse({
                        duration: options.handshakeTimeout,
                        orElse: () => Effect.succeed({ message: "Timeout", code: TIMED_OUT }),
                    })
                )
        );

        if (code === undefined) {
            return yield* checkFailed(message === NO_REASON ? new CheckError(message) : new Error(message));
        }
        // `findSettingsError` has checked the list before the type is asked.
        const accepted: unknown = JSON.parse(String(settings.accepted_statuscodes_json));
        if (typeof code === "number" && checkStatusCode(code, accepted)) {
            return { status: UP, msg: message };
        }
        const name = CLOSE_CODES.get(code);
        return yield* checkFailed(name ? new CheckError(name) : checkError`Unexpected status code: ${code}`);
    }),
};
