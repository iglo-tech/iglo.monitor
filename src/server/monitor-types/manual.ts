import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DOWN, PENDING, UP } from "@/constants";
import type { CheckFindings } from "@/server/monitor-record";
import type { MonitorCheck } from "@/server/monitor-types/check";

/** Any value, because an imported database can hold anything. */
const ManualSettings = Schema.Struct({ manual_status: Schema.optionalKey(Schema.Unknown) });

const MESSAGES = new Map([
    [UP, "Up"],
    [DOWN, "Down"],
]);

/** The status that the owner has set. */
function findingsOf(manualStatus: unknown): CheckFindings {
    if (typeof manualStatus !== "number") {
        const isUnset = manualStatus === null || manualStatus === undefined;
        return { status: PENDING, msg: isUnset ? "Manual monitoring - No status set" : "Pending" };
    }
    return { status: manualStatus, msg: MESSAGES.get(manualStatus) ?? "Pending" };
}

/** A monitor that asks nothing: its owner says how it is. */
export const manualCheck: MonitorCheck<typeof ManualSettings.Type> = {
    config: ManualSettings,
    check: ({ manual_status }) => Effect.sync(() => findingsOf(manual_status)),
};
