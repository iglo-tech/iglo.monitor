import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type { IgloMonitorServer } from "@/server/iglo-monitor-server";
import { SentID } from "@/server/monitor-id";
import { MonitorRepository } from "@/server/repositories/monitors";
import { TagRepository } from "@/server/repositories/tags";
import type { TaggedMonitor } from "@/server/repositories/tags";
import { logModule } from "@/server/services/logging";
import type { SqliteError } from "@/server/services/sqlite";
import { describeCause, legacyRequest, NoArguments, onRequest, RequestRefused } from "@/server/socket-session";
import type { SessionRuntime } from "@/server/socket-session";

/** The database refuses a name and a colour that it cannot store. */
const SentTag = Schema.Struct({
    id: Schema.optionalKey(SentID),
    name: Schema.optionalKey(Schema.Unknown),
    color: Schema.optionalKey(Schema.Unknown),
});
const MonitorTagArguments = Schema.Tuple([SentID, SentID, Schema.Unknown]);

const tagNotFound = Effect.succeed({ ok: false, msg: "tagNotFound", msgi18n: true });

const checkMonitorOwner = Effect.fnUntraced(function* (
    monitorID: typeof SentID.Type,
    userID: number
): Effect.fn.Return<void, RequestRefused | SqliteError, MonitorRepository> {
    if (Option.isNone(yield* MonitorRepository.use((monitors) => monitors.findType(monitorID, userID)))) {
        return yield* new RequestRefused({ message: "You do not own this monitor." });
    }
});

/** The tags, which all accounts share, and their use by the monitors of an account. */
export function tagSocketHandler(
    socket: Parameters<typeof onRequest>[1],
    runtime: SessionRuntime<TagRepository | MonitorRepository>,
    server: Pick<IgloMonitorServer, "sendUpdateMonitorIntoList">
): void {
    /** The change is already stored, or refused, so a failure here must not become the reply. */
    const sendMonitors = (userID: number, monitorIDs: ReadonlyArray<typeof SentID.Type>) =>
        legacyRequest(() => server.sendUpdateMonitorIntoList({ userID }, ...monitorIDs)).pipe(
            Effect.catchCause((cause) =>
                Effect.logError(`Could not send monitors after a change of their tags: ${describeCause(cause)}`)
            ),
            Effect.annotateLogs(logModule("tags"))
        );

    /** All accounts share the tags, so a change can concern the monitors of several. */
    const sendToAccounts = (monitors: ReadonlyArray<TaggedMonitor>) =>
        Effect.forEach(
            new Set(monitors.map(({ userID }) => userID)),
            (userID) =>
                sendMonitors(
                    userID,
                    monitors.flatMap((monitor) => (monitor.userID === userID ? [monitor.monitorID] : []))
                ),
            { discard: true }
        );

    onRequest(runtime, socket, { event: "getTags", args: NoArguments }, () =>
        Effect.map(
            TagRepository.use(({ list }) => list),
            (tags) => ({ tags })
        )
    );

    onRequest(runtime, socket, { event: "addTag", args: Schema.Tuple([SentTag]) }, (_userID, [input]) =>
        Effect.map(
            TagRepository.use((tags) => tags.add(input)),
            (tag) => ({ tag })
        )
    );

    onRequest(runtime, socket, { event: "editTag", args: Schema.Tuple([SentTag]) }, (_userID, [input]) =>
        TagRepository.use((tags) => tags.change(input.id, input)).pipe(
            Effect.tap(({ monitors }) => sendToAccounts(monitors)),
            Effect.map(({ tag }) => ({ ok: true, msg: "Saved.", msgi18n: true, tag })),
            Effect.catchTag("TagNotFound", () => tagNotFound)
        )
    );

    onRequest(runtime, socket, { event: "deleteTag", args: Schema.Tuple([SentID]) }, (_userID, [tagID]) =>
        TagRepository.use((tags) => tags.delete(tagID)).pipe(
            Effect.tap(sendToAccounts),
            Effect.as({ ok: true, msg: "successDeleted", msgi18n: true }),
            Effect.catchTag("TagNotFound", () => tagNotFound)
        )
    );

    onRequest(
        runtime,
        socket,
        { event: "addMonitorTag", args: MonitorTagArguments },
        Effect.fnUntraced(
            function* (userID, [tagID, monitorID, value]) {
                yield* checkMonitorOwner(monitorID, userID);
                yield* TagRepository.use((tags) => tags.addToMonitor({ tagID, monitorID, value }));
                yield* sendMonitors(userID, [monitorID]);
                return { ok: true, msg: "successAdded", msgi18n: true };
            },
            Effect.catchTag("TagNotFound", () => tagNotFound)
        )
    );

    const changeUse = (method: "changeOnMonitor" | "deleteFromMonitor", msg: string) =>
        Effect.fnUntraced(function* (userID: number, [tagID, monitorID, value]: typeof MonitorTagArguments.Type) {
            yield* checkMonitorOwner(monitorID, userID);
            yield* TagRepository.use((tags) => tags[method]({ tagID, monitorID, value })).pipe(
                // The client still shows the tag.
                Effect.tapErrorTag("MonitorTagNotFound", () => sendMonitors(userID, [monitorID]))
            );
            yield* sendMonitors(userID, [monitorID]);
            return { msg, msgi18n: true };
        });

    onRequest(
        runtime,
        socket,
        { event: "editMonitorTag", args: MonitorTagArguments },
        changeUse("changeOnMonitor", "successEdited")
    );

    onRequest(
        runtime,
        socket,
        { event: "deleteMonitorTag", args: MonitorTagArguments },
        changeUse("deleteFromMonitor", "successDeleted")
    );
}
