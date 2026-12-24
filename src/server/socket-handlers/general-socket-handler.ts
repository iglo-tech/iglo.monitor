import * as Effect from "effect/Effect";
import type { createVersionChecker } from "@/server/check-version";
import { sendInfo } from "@/server/client";
import type { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { getPushExample, pushExampleTypes } from "@/server/push-examples";
import { logModule } from "@/server/services/logging";
import type { Settings } from "@/server/settings";
import { legacyRequest, onNotice, onRequest } from "@/server/socket-session";
import type { SessionRuntime } from "@/server/socket-session";

type GeneralSocket = Parameters<typeof onRequest>[1] & { readonly id: string };

const compare = (a: string, b: string) => {
    if (a === b) {
        return 0;
    }
    return a < b ? -1 : 1;
};

/** The games that GameDig can query. */
const gameList = legacyRequest(() => import("gamedig")).pipe(
    Effect.map(({ games }) =>
        Object.entries(games)
            .map(([key, { name, options, extra }]) => ({ keys: [key], pretty: name, options, extra: extra ?? {} }))
            .sort((a, b) => compare(a.pretty, b.pretty))
    )
);

export function generalSocketHandler(
    socket: GeneralSocket,
    runtime: SessionRuntime<never>,
    server: IgloMonitorServer,
    settings: Settings,
    versionChecker: ReturnType<typeof createVersionChecker>
): void {
    onNotice(
        runtime,
        socket,
        { event: "initServerTimezone", module: "initServerTimezone" },
        Effect.fnUntraced(function* (_userID, [timezone]) {
            const name = yield* legacyRequest(() => String(timezone));
            yield* Effect.annotateLogs(Effect.logDebug(`Timezone: ${name}`), logModule("generalSocketHandler"));
            yield* legacyRequest(() => settings.set("initServerTimezone", true));
            yield* legacyRequest(() => server.setTimezone(timezone));
            yield* legacyRequest(() => sendInfo(server, settings, versionChecker, socket));
        })
    );

    onNotice(
        runtime,
        socket,
        { event: "disconnectOtherSocketClients", module: "disconnectAllSocketClients" },
        (userID) => legacyRequest(() => server.disconnectAllSocketClients(userID, socket.id))
    );

    onRequest(runtime, socket, { event: "getGameList", argumentCount: 0 }, () =>
        Effect.map(gameList, (list) => ({ gameList: list }))
    );

    onRequest(
        runtime,
        socket,
        { event: "testChrome", argumentCount: 1 },
        Effect.fnUntraced(function* (_userID, [executable]) {
            const browser = yield* legacyRequest(() => server.getMonitorType("real-browser"));
            const version: string = yield* legacyRequest(() => browser.testChrome(executable));
            return { msg: { key: "foundChromiumVersion", values: [version] } };
        })
    );

    onRequest(runtime, socket, { event: "getPushExample", argumentCount: 1 }, (_userID, [type]) =>
        Effect.map(
            legacyRequest(() => getPushExample(type)),
            (content) => ({ content })
        )
    );

    onRequest(runtime, socket, { event: "getPushExampleList", argumentCount: 0 }, () =>
        Effect.succeed({ list: pushExampleTypes() })
    );
}
