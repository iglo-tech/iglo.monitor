import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { checkSameLogin, confirmPassword } from "@/server/auth";
import type { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import type { AccountRepository } from "@/server/repositories/accounts";
import type { SessionRepository } from "@/server/repositories/sessions";
import type { AuthLimits } from "@/server/services/auth-limits";
import { SettingsStore } from "@/server/services/settings-store";
import { Tunnel, TUNNEL_ROOM } from "@/server/services/tunnel";
import { NoArguments, onNotice, onRequest } from "@/server/socket-session";
import type { SessionRuntime } from "@/server/socket-session";

type TunnelSocket = Parameters<typeof onRequest>[1] & {
    readonly sessionID: string | null;
    join(room: string): void;
    leave(room: string): void;
};

const module = "cloudflared";
/** Without a token, the clients hear that there is none. */
const StartArguments = Schema.Tuple([Schema.optionalKey(Schema.Unknown)]);
/** `confirmPassword` says what is wrong with a password that is not a text. */
const PasswordArgument = Schema.Tuple([Schema.Unknown]);

/** The Cloudflare tunnel. Its state goes to the clients that have joined its group. */
export function cloudflaredSocketHandler(
    socket: TunnelSocket,
    runtime: SessionRuntime<AccountRepository | AuthLimits | SessionRepository | SettingsStore | Tunnel>,
    io: Pick<BunRealtimeAdapter, "to">
): void {
    onNotice(
        runtime,
        socket,
        { event: "cloudflared_join", args: NoArguments, module },
        Effect.fnUntraced(function* (userID) {
            const tunnel = yield* Tunnel;
            yield* Effect.sync(() => socket.join(TUNNEL_ROOM));
            const client = io.to(userID);
            const isInstalled = yield* tunnel.isInstalled;
            yield* Effect.sync(() => client.emit("cloudflared_installed", isInstalled));
            const isRunning = yield* tunnel.isRunning;
            yield* Effect.sync(() => client.emit("cloudflared_running", isRunning));
            const token = yield* tunnel.storedToken;
            yield* Effect.sync(() => client.emit("cloudflared_token", token));
        })
    );

    onNotice(runtime, socket, { event: "cloudflared_leave", args: NoArguments, module }, () =>
        Effect.sync(() => socket.leave(TUNNEL_ROOM))
    );

    onNotice(runtime, socket, { event: "cloudflared_start", args: StartArguments, module }, (_userID, [token]) =>
        Tunnel.use((tunnel) => tunnel.start(token))
    );

    onRequest(
        runtime,
        socket,
        { event: "cloudflared_stop", args: PasswordArgument, answer: () => undefined },
        Effect.fnUntraced(function* (userID, [password]) {
            const login = { userID, sessionID: socket.sessionID || null };
            if (!(yield* SettingsStore.use((settings) => settings.read("disableAuth")))) {
                yield* confirmPassword(login, password);
                yield* checkSameLogin(socket, login);
            }
            yield* Tunnel.use(({ stop }) => stop);
            return {};
        })
    );

    onNotice(runtime, socket, { event: "cloudflared_removeToken", args: NoArguments, module }, () =>
        Tunnel.use(({ removeToken }) => removeToken)
    );
}
