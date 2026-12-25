import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { Realtime } from "@/server/realtime";
import { AppConfig } from "@/server/services/app-config";
import { errorMessage } from "@/server/services/error-message";
import { logModule } from "@/server/services/logging";
import { SettingsStore } from "@/server/services/settings-store";
import type { SettingsError } from "@/server/services/settings-store";

const PROGRAM = "cloudflared";
const INVALID_TOKEN = "Cloudflared error: Token is not valid";
const TOKEN_SETTING = "cloudflaredTunnelToken";

/** The clients that get the state of the tunnel. */
export const TUNNEL_ROOM = "cloudflared";

class OutputError extends Schema.TaggedError<OutputError>()("OutputError", { message: Schema.String }) {}

/** Far more than a token of Cloudflare and the command around it have. */
const MAX_TOKEN_LENGTH = 8192;
const CONTROL_CHARACTER = /[\u0000-\u001F\u007F]/;

/**
 * Also takes the whole command that Cloudflare shows, such as `cloudflared.exe service install <token>`.
 * @returns Null if it cannot be a token
 */
function readToken(text: string) {
    const trimmed = text.trim();
    if (text.length > MAX_TOKEN_LENGTH || CONTROL_CHARACTER.test(trimmed)) {
        return null;
    }
    const words = trimmed.split(" ");
    return words[words.lastIndexOf("install") + 1 || words.length] || trimmed;
}

/** How long a process has to end by itself when the server stops. */
const END_TIME = "2 seconds";

type Child = ReturnType<typeof spawnTunnel>;

const endProcess = Effect.fnUntraced(function* (child: Child) {
    child.kill("SIGINT");
    const ended = Effect.interruptible(Effect.promise(() => child.exited));
    yield* Effect.raceFirst(ended, Effect.interruptible(Effect.sleep(END_TIME)));
    // Does nothing to a process that has ended.
    child.kill("SIGKILL");
    yield* Effect.promise(() => child.exited);
});

/** How many characters at the end of the text can be the start of the token. */
function countTokenStart(text: string, token: string) {
    let count = Math.min(text.length, token.length - 1);
    while (!token.startsWith(text.slice(text.length - count))) {
        count--;
    }
    return count;
}

const spawnTunnel = (program: string, token: string) =>
    Bun.spawn([program, "tunnel", "--no-autoupdate", "run"], {
        // The token is passed through the environment.
        // oxlint-disable-next-line iglo/no-process-env -- The process gets the environment of the server, not settings.
        env: { ...process.env, TUNNEL_TOKEN: token },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
    });

/** The Cloudflare tunnel, a process of `cloudflared`. */
export class Tunnel extends Context.Service<
    Tunnel,
    {
        readonly isInstalled: Effect.Effect<boolean>;
        /** Null before the first start. */
        readonly isRunning: Effect.Effect<boolean | null>;
        readonly storedToken: Effect.Effect<unknown, SettingsError>;
        readonly removeToken: Effect.Effect<void, SettingsError>;
        /** Stores the token and starts the tunnel. The clients hear what goes wrong with the start. */
        start(token: unknown): Effect.Effect<void, SettingsError>;
        /** Starts the tunnel with the token of the configuration, which is then stored, or with the stored one. */
        readonly startAutomatically: Effect.Effect<void, SettingsError>;
        /** Does not wait for the end of the process. */
        readonly stop: Effect.Effect<void>;
    }
>()("iglo.monitor/services/Tunnel") {
    static readonly layer = Layer.effect(
        Tunnel,
        Effect.gen(function* () {
            const { searchPath, cloudflaredToken } = yield* AppConfig;
            const settings = yield* SettingsStore;
            const { adapter } = yield* Realtime;
            const scope = yield* Scope.Scope;
            /** Every process that has not ended, also after a stop. */
            const children = new Set<Child>();
            /** The process that a stop would end. */
            let current: Child | undefined;
            /** The process that was started last. Only its end is news for the clients. */
            let latest: Child | undefined;
            let isRunning: boolean | null = null;
            let isEnding = false;

            const clients = () => adapter.to(TUNNEL_ROOM);
            const announce = (message: string) =>
                Effect.sync(() => {
                    clients().emit("cloudflared_running", isRunning);
                    clients().emit("cloudflared_message", message);
                });
            const announceError = (message: string) =>
                Effect.sync(() => clients().emit("cloudflared_errorMessage", message));
            const findProgram = Effect.sync(() => Bun.which(PROGRAM, { PATH: searchPath }));

            /** Passes on what the process writes to a stream, without the token. */
            const follow = Effect.fnUntraced(
                function* (
                    stream: ReadableStream<Uint8Array>,
                    token: string,
                    passOn: (text: string) => Effect.Effect<void>
                ) {
                    const reader = stream.getReader();
                    const decoder = new TextDecoder();
                    const read = Effect.tryPromise({
                        try: () => reader.read(),
                        catch: (error) => new OutputError({ message: errorMessage(error) }),
                    });
                    let rest = "";
                    let chunk = yield* read;
                    while (!chunk.done) {
                        const received = rest + decoder.decode(chunk.value, { stream: true });
                        const text = received.replaceAll(token, "[redacted]");
                        // The next chunk can have the other part of the token.
                        const end = text.length - countTokenStart(text, token);
                        rest = text.slice(end);
                        if (end > 0) {
                            yield* passOn(text.slice(0, end));
                        }
                        chunk = yield* read;
                    }
                    if (rest !== "") {
                        yield* passOn(rest);
                    }
                },
                Effect.catchTag("OutputError", ({ message }) => announceError(message))
            );
            const followBoth = (child: Child, token: string) =>
                Effect.all(
                    [
                        follow(child.stdout, token, (text) => Effect.sync(() => process.stdout.write(text))),
                        follow(child.stderr, token, (text) =>
                            Effect.andThen(
                                Effect.sync(() => process.stderr.write(text)),
                                announceError(text)
                            )
                        ),
                    ],
                    { concurrency: "unbounded", discard: true }
                );

            const run = Effect.fnUntraced(
                function* (program: string, token: string) {
                    const child = yield* Effect.try({
                        try: () => spawnTunnel(program, token),
                        // The error can quote the environment, and with it the token.
                        catch: () => new OutputError({ message: `Cloudflared error: ${PROGRAM} cannot be started` }),
                    });
                    children.add(child);
                    current = child;
                    latest = child;
                    isRunning = true;
                    yield* announce("Starting cloudflared");
                    const end = Effect.gen(function* () {
                        yield* followBoth(child, token);
                        yield* Effect.promise(() => child.exited);
                        children.delete(child);
                        if (current === child) {
                            current = undefined;
                        }
                        if (latest === child) {
                            isRunning = false;
                            yield* announce("Stopped cloudflared");
                        }
                    });
                    yield* Effect.forkIn(end, scope);
                },
                Effect.catchTag("OutputError", ({ message }) => announceError(message))
            );

            const startWith = Effect.fnUntraced(function* (token: string | null) {
                if (isEnding) {
                    return;
                }
                if (current !== undefined) {
                    return yield* announceError("Already started");
                }
                const program = yield* findProgram;
                if (program === null) {
                    return yield* announceError(`Cloudflared error: ${PROGRAM} is not found`);
                }
                if (token === null) {
                    return yield* announceError(INVALID_TOKEN);
                }
                if (token === "") {
                    return yield* announceError("Cloudflared error: Token is not set");
                }
                return yield* run(program, token);
            });

            yield* Effect.addFinalizer(() =>
                Effect.suspend(() => {
                    isEnding = true;
                    return Effect.forEach(children, endProcess, { concurrency: "unbounded", discard: true });
                })
            );

            const storedToken = settings.read(TOKEN_SETTING);

            return Tunnel.of({
                isInstalled: Effect.map(findProgram, (program) => program !== null),
                isRunning: Effect.sync(() => isRunning),
                storedToken,
                removeToken: settings.set(TOKEN_SETTING, "", null),
                start: Effect.fn("Tunnel.start")(function* (token: unknown) {
                    const isGiven = typeof token === "string" && token !== "";
                    const read = isGiven ? readToken(token) : "";
                    if (isGiven && read !== null) {
                        yield* settings.set(TOKEN_SETTING, token, null);
                    }
                    yield* startWith(read);
                }),
                startAutomatically: Effect.gen(function* () {
                    const configured = cloudflaredToken && Redacted.value(cloudflaredToken);
                    if (configured !== undefined && readToken(configured) === null) {
                        yield* Effect.logWarning(
                            "The cloudflared token from args or env var is not valid, so it is ignored."
                        );
                    } else if (configured !== undefined) {
                        yield* settings.set(TOKEN_SETTING, configured, null);
                        yield* Effect.logInfo("Use cloudflared token from args or env var");
                    }
                    const token = yield* storedToken;
                    if (token) {
                        yield* Effect.logInfo("Start cloudflared");
                        yield* startWith(readToken(String(token)));
                    }
                }).pipe(Effect.annotateLogs(logModule("cloudflare"))),
                stop: Effect.gen(function* () {
                    yield* announce("Stopping cloudflared");
                    current?.kill("SIGINT");
                    current = undefined;
                }),
            });
        })
    );
}
