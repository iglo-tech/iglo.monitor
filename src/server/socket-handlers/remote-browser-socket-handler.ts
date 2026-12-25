import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type { RepositoryRuntime } from "@/server/app-runtime";
import type { BunRealtimeAdapter } from "@/server/bun-websocket-server";
import { sendRemoteBrowserList } from "@/server/client";
import { readForm } from "@/server/client-form";
import { log } from "@/server/logger";
import { SentID } from "@/server/monitor-id";
import { RemoteBrowserRepository } from "@/server/repositories/remote-browsers";
import type { RemoteBrowserInput } from "@/server/repositories/remote-browsers";
import { legacyRequest, onRequest } from "@/server/socket-session";

interface BrowserMonitors {
    resetRemoteBrowser(browserID: typeof SentID.Type, userID: number): Promise<void>;
    testRemoteBrowser(url: unknown): Promise<boolean>;
}

/** The remote browsers of an account. */
export function remoteBrowserSocketHandler(
    socket: Parameters<typeof onRequest>[1],
    runtime: RepositoryRuntime,
    io: Pick<BunRealtimeAdapter, "to">,
    server: {
        getLoadedMonitorType(type: "real-browser"): BrowserMonitors | undefined;
        getMonitorType(type: "real-browser"): Promise<BrowserMonitors>;
    }
): void {
    const sendBrowsers = (userID: number) => legacyRequest(() => sendRemoteBrowserList(runtime, io, { userID }));

    /** Ends the open connections to a browser that was changed or deleted. */
    const reset = (browserID: typeof SentID.Type, userID: number) =>
        legacyRequest(() => server.getLoadedMonitorType("real-browser")?.resetRemoteBrowser(browserID, userID));

    onRequest(
        runtime,
        socket,
        { event: "addRemoteBrowser", args: Schema.Tuple([Schema.Unknown, SentID]) },
        Effect.fnUntraced(function* (userID, [sent, browserID]) {
            const browser = yield* readForm(sent);
            const id = yield* RemoteBrowserRepository.use((browsers) =>
                browserID ? browsers.change(browserID, browser, userID) : browsers.add(browser, userID)
            );
            if (browserID) {
                yield* reset(id, userID);
            }
            yield* sendBrowsers(userID);
            return { msg: "Saved.", msgi18n: true, id };
        })
    );

    onRequest(
        runtime,
        socket,
        { event: "deleteRemoteBrowser", args: Schema.Tuple([SentID]) },
        Effect.fnUntraced(function* (userID, [browserID]) {
            const id = yield* RemoteBrowserRepository.use((browsers) => browsers.delete(browserID, userID));
            yield* reset(id, userID);
            yield* sendBrowsers(userID);
            return { msg: "successDeleted", msgi18n: true };
        })
    );

    onRequest(
        runtime,
        socket,
        { event: "testRemoteBrowser", args: Schema.Tuple([Schema.Unknown]) },
        Effect.fnUntraced(function* (_userID, [sent]) {
            const { url }: RemoteBrowserInput = yield* readForm(sent);
            yield* legacyRequest(() => server.getMonitorType("real-browser")).pipe(
                Effect.flatMap((monitors) => legacyRequest(() => monitors.testRemoteBrowser(url))),
                Effect.tapError(({ cause }) => Effect.sync(() => log.error("remoteBrowser", cause)))
            );
            return { msg: "Connected Successfully." };
        })
    );
}
