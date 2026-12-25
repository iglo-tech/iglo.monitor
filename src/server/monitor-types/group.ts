import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DOWN, PENDING, UP } from "@/constants";
import { checkError } from "@/server/connection-error";
import { lineage } from "@/server/monitor-tree";
import { CheckFailed } from "@/server/monitor-types/check";
import type { MonitorCheck } from "@/server/monitor-types/check";
import { HeartbeatRepository } from "@/server/repositories/heartbeats";
import { Sqlite } from "@/server/services/sqlite";

const GroupSettings = Schema.Struct({ id: Schema.Number });

const ChildRow = Schema.Struct({ id: Schema.Number, name: Schema.Unknown, active: Schema.Unknown });

const down = (message: Error) => new CheckFailed({ message: message.message, cause: message });

/** A group is as bad as the worst of its children that are not paused. */
export const makeGroupCheck = Effect.gen(function* () {
    const sqlite = yield* Sqlite;
    const heartbeats = yield* HeartbeatRepository;

    const check = Effect.fnUntraced(
        function* ({ id }: typeof GroupSettings.Type) {
            const children = yield* sqlite.getAll(
                ChildRow,
                `SELECT id, name, active FROM monitor WHERE parent = ? AND id NOT IN ${lineage("?")}`,
                [id, id]
            );
            if (children.length === 0) {
                return { status: PENDING, msg: "Group empty" };
            }

            const downChildren: Array<string> = [];
            const pendingChildren: Array<string> = [];
            for (const child of children.filter(({ active }) => Boolean(active))) {
                const label = String(child.name || `#${child.id}`);
                // The beat that was stored last, not the one with the latest time.
                const beat = yield* heartbeats.lastStored(child.id);
                if (beat?.status === DOWN) {
                    downChildren.push(label);
                } else if (!beat || beat.status === PENDING) {
                    pendingChildren.push(label);
                }
            }

            const pending = pendingChildren.join(", ");
            if (downChildren.length > 0) {
                const names = downChildren.join(", ");
                return yield* down(
                    pendingChildren.length > 0
                        ? checkError`Child monitors down: ${names}; pending: ${pending}`
                        : checkError`Child monitors down: ${names}`
                );
            }
            return pendingChildren.length > 0
                ? { status: PENDING, msg: `Pending child monitors: ${pending}` }
                : { status: UP, msg: "All children up and running" };
        },
        Effect.catchTag("SqliteError", (error) =>
            Effect.fail(new CheckFailed({ message: error.message, cause: error }))
        )
    );

    const definition: MonitorCheck<typeof GroupSettings.Type> = { config: GroupSettings, check };
    return definition;
});
