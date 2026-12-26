import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { createVersionChecker } from "@/server/check-version";
import { sendInfo } from "@/server/client";
import type { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { getPushExample, pushExampleTypes } from "@/server/push-examples";
import { logModule } from "@/server/services/logging";
import type { Settings } from "@/server/settings";
import { legacyRequest, NoArguments, onNotice, onRequest, RequestRefused } from "@/server/socket-session";
import type { SessionRuntime } from "@/server/socket-session";

type GeneralSocket = Parameters<typeof onRequest>[1] & Parameters<typeof sendInfo>[3] & { readonly id: string };

const TimezoneArguments = Schema.Tuple([Schema.String]);
/** Without a path, the server looks for the program. */
const ChromeArguments = Schema.Tuple([Schema.NullOr(Schema.String)]);
const UNKNOWN_EXAMPLE = "Unknown push example.";
const PushExampleArguments = Schema.Tuple([Schema.String]);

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
        { event: "initServerTimezone", args: TimezoneArguments, module: "initServerTimezone" },
        Effect.fnUntraced(function* (_userID, [timezone]) {
            yield* Effect.annotateLogs(Effect.logDebug(`Timezone: ${timezone}`), logModule("generalSocketHandler"));
            yield* legacyRequest(() => settings.set("initServerTimezone", true));
            yield* legacyRequest(() => server.setTimezone(timezone));
            yield* sendInfo(server, settings, versionChecker, socket);
        })
    );

    onNotice(
        runtime,
        socket,
        { event: "disconnectOtherSocketClients", args: NoArguments, module: "disconnectAllSocketClients" },
        (userID) => legacyRequest(() => server.disconnectAllSocketClients(userID, socket.id))
    );

    onRequest(runtime, socket, { event: "getGameList", args: NoArguments }, () =>
        Effect.map(gameList, (list) => ({ gameList: list }))
    );

    onRequest(
        runtime,
        socket,
        { event: "testChrome", args: ChromeArguments },
        Effect.fnUntraced(function* (_userID, [executable]) {
            const browser = yield* legacyRequest(() => server.getMonitorType("real-browser"));
            const version: string = yield* legacyRequest(() => browser.testChrome(executable));
            return { msg: { key: "foundChromiumVersion", values: [version] } };
        })
    );

    onRequest(
        runtime,
        socket,
        { event: "getPushExample", args: PushExampleArguments, invalid: UNKNOWN_EXAMPLE },
        (_userID, [type]) => {
            const content = getPushExample(type);
            return content === undefined
                ? Effect.fail(new RequestRefused({ message: UNKNOWN_EXAMPLE }))
                : Effect.succeed({ content });
        }
    );

    onRequest(runtime, socket, { event: "getPushExampleList", args: NoArguments }, () =>
        Effect.succeed({ list: pushExampleTypes() })
    );
}
