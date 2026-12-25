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
const TOKEN_SETTING = "cloudflaredTunnelToken";

/** The clients that get the state of the tunnel. */
export const TUNNEL_ROOM = "cloudflared";

class OutputError extends Schema.TaggedError<OutputError>()("OutputError", { message: Schema.String }) {}

/** Also takes the whole command that Cloudflare shows, such as `cloudflared.exe service install <token>`. */
const readToken = (text: string) => /(?:^|.* )install (?<token>[^ ]+)/.exec(text.trim())?.groups?.token ?? text.trim();

const spawnTunnel = (program: string, token: string) =>
    Bun.spawn([program, "tunnel", "--no-autoupdate", "run"], {
        // The token is passed through the environment.
        // oxlint-disable-next-line iglo/no-process-env -- The process gets the environment of the server, not settings.
        env: { ...process.env, TUNNEL_TOKEN: token },
        stdin: "ignore",
        stdout: "inherit",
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
            let current: ReturnType<typeof spawnTunnel> | undefined;
            let isRunning: boolean | null = null;

            const emit = (event: string, value: unknown) =>
                Effect.sync(() => adapter.to(TUNNEL_ROOM).emit(`cloudflared_${event}`, value));
            const announce = (message: string) =>
                Effect.andThen(
                    Effect.suspend(() => emit("running", isRunning)),
                    emit("message", message)
                );
            const announceError = (message: string) => emit("errorMessage", message);
            const findProgram = Effect.sync(() => Bun.which(PROGRAM, { PATH: searchPath }));

            /** Passes on what the process writes, and says when it has ended. */
            const follow = Effect.fnUntraced(
                function* (child: ReturnType<typeof spawnTunnel>, token: string) {
                    const reader = child.stderr.getReader();
                    const decoder = new TextDecoder();
                    const read = Effect.tryPromise({
                        try: () => reader.read(),
                        catch: (error) => new OutputError({ message: errorMessage(error) }),
                    });
                    let chunk = yield* read;
                    while (!chunk.done) {
                        const text = decoder.decode(chunk.value, { stream: true }).replaceAll(token, "[redacted]");
                        process.stderr.write(text);
                        yield* announceError(text);
                        chunk = yield* read;
                    }
                },
                Effect.catchTag("OutputError", ({ message }) => announceError(message))
            );

            const run = Effect.fnUntraced(
                function* (program: string, token: string) {
                    const child = yield* Effect.try({
                        try: () => spawnTunnel(program, token),
                        catch: (error) => new OutputError({ message: errorMessage(error) }),
                    });
                    current = child;
                    isRunning = true;
                    yield* announce("Starting cloudflared");
                    const end = Effect.gen(function* () {
                        yield* follow(child, token);
                        yield* Effect.promise(() => child.exited);
                        // After a stop, another process may have taken its place.
                        if (current === undefined || current === child) {
                            current = undefined;
                            isRunning = false;
                            yield* announce("Stopped cloudflared");
                        }
                    });
                    yield* Effect.forkIn(end, scope);
                },
                Effect.catchTag("OutputError", ({ message }) => announceError(message))
            );

            const startWith = Effect.fnUntraced(function* (token: string) {
                if (current !== undefined) {
                    return yield* announceError("Already started");
                }
                const program = yield* findProgram;
                if (program === null) {
                    return yield* announceError(`Cloudflared error: ${PROGRAM} is not found`);
                }
                if (token === "") {
                    return yield* announceError("Cloudflared error: Token is not set");
                }
                return yield* run(program, token);
            });

            const storedToken = settings.read(TOKEN_SETTING);

            return Tunnel.of({
                isInstalled: Effect.map(findProgram, (program) => program !== null),
                isRunning: Effect.sync(() => isRunning),
                storedToken,
                removeToken: settings.set(TOKEN_SETTING, "", null),
                start: Effect.fn("Tunnel.start")(function* (token: unknown) {
                    const isGiven = typeof token === "string" && token !== "";
                    if (isGiven) {
                        yield* settings.set(TOKEN_SETTING, token, null);
                    }
                    yield* startWith(isGiven ? readToken(token) : "");
                }),
                startAutomatically: Effect.gen(function* () {
                    if (cloudflaredToken !== undefined) {
                        yield* settings.set(TOKEN_SETTING, Redacted.value(cloudflaredToken), null);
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
