import { monitorPropertyColumns } from "@/db/schema/column-metadata";
import { expectedMonitorColumns } from "@/db/schema/expected-schema";
import type { CheckedMonitor } from "@/server/monitor-check";
import type { PlainMonitor } from "@/server/monitor-record";
import { packResponse } from "@/server/stored-response";

const names = Object.entries(monitorPropertyColumns);
const properties = expectedMonitorColumns.flatMap((column) =>
    names.filter(([, name]) => name === column).map(([property]) => ({ property, column }))
);

/** The questions that the types ask a monitor. */
class LegacyMonitor {
    declare accepted_statuscodes_json: string;
    declare expiryNotification?: unknown;
    declare ignoreTls?: unknown;
    declare invertKeyword?: unknown;
    declare response_max_length: number;
    declare save_error_response?: unknown;
    declare save_response?: unknown;
    declare upsideDown?: unknown;

    getAcceptedStatuscodes(): Array<string> {
        // oxlint-disable-next-line typescript/no-unsafe-return -- `findSettingsError` has checked it before the type is asked.
        return JSON.parse(this.accepted_statuscodes_json);
    }

    getIgnoreTls() {
        return Boolean(this.ignoreTls);
    }

    getSaveErrorResponse() {
        return Boolean(this.save_error_response);
    }

    getSaveResponse() {
        return Boolean(this.save_response);
    }

    isEnabledExpiryNotification() {
        return Boolean(this.expiryNotification);
    }

    isInvertKeyword() {
        return Boolean(this.invertKeyword);
    }

    isUpsideDown() {
        return Boolean(this.upsideDown);
    }

    async saveResponseData(beat: { response?: string | null }, data: unknown) {
        if (data !== undefined) {
            beat.response = await packResponse(data, this.response_max_length);
        }
    }
}

/** With these properties, whatever they are. */
export function legacyMonitorWith<Values extends object>(values: Values) {
    const monitor: LegacyMonitor = Object.assign(new LegacyMonitor(), values);
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- The types read columns that a database can hold anything in (#113).
    return monitor as CheckedMonitor & LegacyMonitor;
}

/**
 * A monitor as the check of a type reads it until #113 has rewritten all of them: each column also under its old name,
 * unless it is empty. A check adds its access token and proxy to it.
 */
export function legacyMonitor(monitor: PlainMonitor) {
    const named = properties.filter(({ column }) => monitor[column] !== null);
    return legacyMonitorWith({
        ...monitor,
        ...Object.fromEntries(named.map(({ property, column }) => [property, monitor[column]])),
    });
}
