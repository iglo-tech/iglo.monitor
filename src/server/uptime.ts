import * as Schema from "effect/Schema";
import { DOWN, MAINTENANCE, PENDING, UP } from "@/constants";

export const UptimeExtras = Schema.Record(Schema.String, Schema.Json);

/** The results of the checks of one minute, hour or day. */
export interface UptimeBucket {
    readonly up: number;
    readonly down: number;
    readonly avgPing: number;
    readonly minPing: number;
    readonly maxPing: number;
    /** What else is stored with them, such as the number of checks under maintenance. */
    readonly extras: typeof UptimeExtras.Type;
}

export type UptimeUnit = "minute" | "hour" | "day";

/** A bucket with its start, in seconds. */
export interface UptimeRow extends UptimeBucket {
    readonly timestamp: number;
}

export interface UptimeChange {
    readonly buckets: Readonly<Record<UptimeUnit, UptimeRow>>;
    /** The oldest bucket that stays, for the units whose old ones are deleted with every beat. */
    readonly keepFrom: Readonly<Record<"minute" | "hour", number>>;
}

interface StagedBeat {
    readonly change: UptimeChange;
    readonly commit: () => void;
}

export interface UptimeSummary {
    readonly uptime: number;
    readonly avgPing: number | null;
}

export interface UptimeStats {
    readonly day: UptimeSummary;
    readonly week: UptimeSummary;
    readonly month: UptimeSummary;
    readonly year: UptimeSummary;
}

const SECONDS: Readonly<Record<UptimeUnit, number>> = { minute: 60, hour: 3600, day: 86_400 };
/** A day of minutes, 30 days of hours and a year of days. */
const KEPT: Readonly<Record<UptimeUnit, number>> = { minute: 1440, hour: 720, day: 365 };

const emptyBucket = (): UptimeBucket => ({ up: 0, down: 0, avgPing: 0, minPing: 0, maxPing: 0, extras: {} });

/** The start of the bucket in UTC that this moment falls into. */
const startOf = (unit: UptimeUnit, now: number) => Math.floor(now / 1000 / SECONDS[unit]) * SECONDS[unit];

/** Statistics are read from after this bucket. */
export const oldestKept = (unit: UptimeUnit, now: number) => startOf(unit, now) - KEPT[unit] * SECONDS[unit];

function withPing(bucket: UptimeBucket, ping: number): UptimeBucket {
    const { up } = bucket;
    if (Number.isNaN(ping)) {
        return bucket;
    }
    if (up === 1) {
        return { ...bucket, avgPing: ping, minPing: ping, maxPing: ping };
    }
    return {
        ...bucket,
        avgPing: (bucket.avgPing * (up - 1) + ping) / up,
        minPing: Math.min(bucket.minPing, ping),
        maxPing: Math.max(bucket.maxPing, ping),
    };
}

function withBeat(bucket: UptimeBucket, status: number, ping: number): UptimeBucket {
    switch (status) {
        case UP:
            return withPing({ ...bucket, up: bucket.up + 1 }, ping);
        case DOWN:
        case PENDING:
            return { ...bucket, down: bucket.down + 1 };
        case MAINTENANCE: {
            const { maintenance } = bucket.extras;
            return {
                ...bucket,
                extras: { ...bucket.extras, maintenance: typeof maintenance === "number" ? maintenance + 1 : 1 },
            };
        }
        default:
            // oxlint-disable-next-line iglo/no-throw -- a bug of the caller; inside an Effect it becomes a defect
            throw new Error("Invalid status");
    }
}

/** The uptime of one monitor, in memory. */
export class Uptime {
    readonly #buckets: Readonly<Record<UptimeUnit, Map<number, UptimeRow>>> = {
        minute: new Map(),
        hour: new Map(),
        day: new Map(),
    };
    /** The buckets of the last beat since this was loaded. They count if the period asked for has none. */
    #last: Readonly<Record<UptimeUnit, UptimeBucket>> | null = null;

    /** The rows of each unit come in the order of their time. */
    constructor(stored: Readonly<Record<UptimeUnit, ReadonlyArray<UptimeRow>>>) {
        for (const unit of ["minute", "hour", "day"] as const) {
            for (const row of stored[unit]) {
                this.#set(unit, row);
            }
        }
    }

    #set(unit: UptimeUnit, row: UptimeRow) {
        const buckets = this.#buckets[unit];
        buckets.set(row.timestamp, row);
        const [oldest] = buckets.keys();
        if (buckets.size > KEPT[unit] && oldest !== undefined) {
            buckets.delete(oldest);
        }
    }

    /** What a beat changes. The memory changes only with `commit`, once that is stored. */
    stage(status: number, ping: number, now: number): StagedBeat {
        const next = (unit: UptimeUnit): UptimeRow => {
            const timestamp = startOf(unit, now);
            return { ...withBeat(this.#buckets[unit].get(timestamp) ?? emptyBucket(), status, ping), timestamp };
        };
        const buckets = { minute: next("minute"), hour: next("hour"), day: next("day") };
        return {
            change: { buckets, keepFrom: { minute: oldestKept("minute", now), hour: oldestKept("hour", now) } },
            commit: () => {
                this.#set("minute", buckets.minute);
                this.#set("hour", buckets.hour);
                this.#set("day", buckets.day);
                this.#last = buckets;
            },
        };
    }

    /** The buckets of the last `count` units, the newest first. */
    #recent(unit: UptimeUnit, count: number, now: number) {
        const found: Array<UptimeRow> = [];
        const newest = startOf(unit, now);
        const oldest = newest - SECONDS[unit] * (count - 1);
        for (let timestamp = newest; timestamp >= oldest; timestamp -= SECONDS[unit]) {
            const bucket = this.#buckets[unit].get(timestamp);
            if (bucket) {
                found.push(bucket);
            }
        }
        return found;
    }

    #summary(unit: UptimeUnit, count: number, now: number): UptimeSummary {
        let up = 0;
        let down = 0;
        let totalPing = 0;
        const add = (bucket: UptimeBucket) => {
            up += bucket.up;
            down += bucket.down;
            totalPing += bucket.avgPing * bucket.up;
        };
        this.#recent(unit, count, now).forEach(add);
        if (up + down === 0 && this.#last) {
            add(this.#last[unit]);
        }
        return { uptime: up + down === 0 ? 0 : up / (up + down), avgPing: up === 0 ? null : totalPing / up };
    }

    stats(now: number): UptimeStats {
        return {
            day: this.#summary("minute", 1440, now),
            week: this.#summary("hour", 168, now),
            month: this.#summary("day", 30, now),
            year: this.#summary("day", 365, now),
        };
    }

    /** The points of a chart, the newest first. */
    points(unit: UptimeUnit, count: number, now: number) {
        return this.#recent(unit, count, now).map(({ extras, timestamp, ...counts }) => ({
            ...counts,
            ...extras,
            timestamp,
        }));
    }
}

export type ChartPoint = ReturnType<Uptime["points"]>[number];
