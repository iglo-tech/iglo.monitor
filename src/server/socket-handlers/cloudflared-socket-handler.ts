import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { confirmPassword } from "@/server/auth";
import type { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import type { AccountRepository } from "@/server/repositories/accounts";
import type { AuthLimits } from "@/server/services/auth-limits";
import { SettingsStore } from "@/server/services/settings-store";
import { Tunnel, TUNNEL_ROOM } from "@/server/services/tunnel";
import { NoArguments, onNotice, onRequest } from "@/server/socket-session";
import type { SessionRuntime } from "@/server/socket-session";

type TunnelSocket = Parameters<typeof onRequest>[1] & {
    join(room: string): void;
    leave(room: string): void;
};

const module = "cloudflared";
/** Without a token, the clients hear that there is none. */
const StartArguments = Schema.Tuple([Schema.Unknown]);
/** `confirmPassword` says what is wrong with a password that is not a text. */
const PasswordArgument = Schema.Tuple([Schema.Unknown]);

/** The Cloudflare tunnel. Its state goes to the clients that have joined its group. */
export function cloudflaredSocketHandler(
    socket: TunnelSocket,
    runtime: SessionRuntime<AccountRepository | AuthLimits | SettingsStore | Tunnel>,
    io: Pick<BunRealtimeAdapter, "to">
): void {
    onNotice(
        runtime,
        socket,
        { event: "cloudflared_join", args: NoArguments, module },
        Effect.fnUntraced(function* (userID) {
            const tunnel = yield* Tunnel;
            const emit = (event: string, value: unknown) =>
                Effect.sync(() => io.to(userID).emit(`cloudflared_${event}`, value));
            yield* Effect.sync(() => socket.join(TUNNEL_ROOM));
            yield* emit("installed", yield* tunnel.isInstalled);
            yield* emit("running", yield* tunnel.isRunning);
            yield* emit("token", yield* tunnel.storedToken);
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
        { event: "cloudflared_stop", args: PasswordArgument, answersOnlyRefusals: true },
        Effect.fnUntraced(function* (userID, [password]) {
            if (!(yield* SettingsStore.use((settings) => settings.read("disableAuth")))) {
                yield* confirmPassword(userID, password);
            }
            yield* Tunnel.use(({ stop }) => stop);
            return {};
        })
    );

    onNotice(runtime, socket, { event: "cloudflared_removeToken", args: NoArguments, module }, () =>
        Tunnel.use(({ removeToken }) => removeToken)
    );
}
