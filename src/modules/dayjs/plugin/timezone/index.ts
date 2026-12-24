/**
 * Replaces dayjs/plugin/timezone (MIT, https://github.com/iamkun/dayjs), which keeps the wall time of the target
 * zone as a local time of the host. That gives wrong offsets around the host's clock changes, and cannot hold a
 * wall time that the host skips. Here the wall time is kept in the UTC fields, so the host's zone plays no part.
 * The utc plugin must be extended first.
 */
import type { ConfigType, Dayjs, PluginFunc } from "dayjs";

const millisecondsPerMinute = 60_000;
const wallTimeFormat = "YYYY-MM-DDTHH:mm:ss.SSS";

/** The fields of Day.js that its plugins share. A zoned time has the wall time in the UTC fields of `$d`. */
type Zoned = Dayjs & {
    $d: Date;
    $L: string;
    $x: { $timezone?: string; $zoneOffset?: number };
};

const formatters = new Map<string, Intl.DateTimeFormat>();

function getFormatter(timezone: string | undefined, timeZoneName: "short" | "long" = "short") {
    const key = JSON.stringify([timezone, timeZoneName]);
    const cached = formatters.get(key);
    if (cached) {
        return cached;
    }
    const formatter = new Intl.DateTimeFormat("en-US", {
        hourCycle: "h23",
        timeZone: timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        timeZoneName,
    });
    formatters.set(key, formatter);
    return formatter;
}

/** The offset of a zone from UTC at an instant, in minutes. */
function getZoneOffset(timestamp: number, timezone: string | undefined) {
    const parts = new Map(
        getFormatter(timezone)
            .formatToParts(timestamp)
            .map(({ type, value }) => [type, Number(value)])
    );
    const read = (type: Intl.DateTimeFormatPartTypes) => parts.get(type) ?? 0;
    const wallTime = Date.UTC(
        read("year"),
        read("month") - 1,
        read("day"),
        read("hour"),
        read("minute"),
        read("second")
    );
    return Math.round((wallTime - timestamp) / millisecondsPerMinute);
}

/**
 * Finds the instant at which a zone shows a wall time. The guessed offset decides which one of a repeated hour is
 * meant. A wall time in a skipped hour moves forward.
 */
function toInstant(wallTime: number, guess: number, timezone: string | undefined) {
    const at = (offset: number) => wallTime - offset * millisecondsPerMinute;
    const first = getZoneOffset(at(guess), timezone);
    if (first === guess) {
        return at(guess);
    }
    const second = getZoneOffset(at(first), timezone);
    return at(Math.min(first, second));
}

const plugin: PluginFunc = (_option, dayjsClass, dayjs) => {
    const proto = dayjsClass.prototype;
    // oxlint-disable-next-line typescript/unbound-method -- a Day.js plugin wraps methods, and calls them with `this`
    const { format, isUTC, startOf, utcOffset, valueOf } = proto;
    const getOffset: (this: Dayjs) => number = utcOffset;
    let defaultTimezone: string | undefined;

    function toZone(timestamp: number, timezone: string | undefined, locale: string) {
        const offset = getZoneOffset(timestamp, timezone);
        const options = {
            locale,
            utc: true,
            x: { $timezone: timezone, $zoneOffset: offset === 0 ? undefined : offset },
        };
        return dayjs(new Date(timestamp + offset * millisecondsPerMinute), options);
    }

    proto.tz = function (this: Zoned, timezone = defaultTimezone, keepLocalTime = false) {
        if (!this.isValid()) {
            return this.clone();
        }
        const timestamp = keepLocalTime
            ? toInstant(dayjs.utc(this.format(wallTimeFormat)).valueOf(), this.utcOffset(), timezone)
            : this.valueOf();
        return toZone(timestamp, timezone, this.$L);
    };

    proto.valueOf = function (this: Zoned) {
        const { $zoneOffset } = this.$x;
        return $zoneOffset === undefined ? valueOf.call(this) : this.$d.getTime() - $zoneOffset * millisecondsPerMinute;
    };

    function getOrSetOffset(this: Zoned): number;
    function getOrSetOffset(this: Zoned, offset: number | string, keepLocalTime?: boolean): Dayjs;
    function getOrSetOffset(this: Zoned, offset?: number | string, keepLocalTime?: boolean) {
        return offset === undefined
            ? (this.$x.$zoneOffset ?? getOffset.call(this))
            : utcOffset.call(this, offset, keepLocalTime);
    }
    proto.utcOffset = getOrSetOffset;

    proto.isUTC = function (this: Zoned) {
        return this.$x.$zoneOffset === undefined && isUTC.call(this);
    };

    proto.format = function (this: Zoned, template) {
        return format.call(this, template ?? (this.$x.$zoneOffset === undefined ? undefined : "YYYY-MM-DDTHH:mm:ssZ"));
    };

    // endOf calls startOf with a second argument that its public type leaves out.
    proto.startOf = function (this: Zoned, ...args) {
        const { $timezone } = this.$x;
        if ($timezone === undefined || args[0] === undefined) {
            return startOf.apply(this, args);
        }
        const wallTime = startOf.apply(dayjs(this.$d, { locale: this.$L, utc: true }), args).valueOf();
        return toZone(toInstant(wallTime, this.utcOffset(), $timezone), $timezone, this.$L);
    };

    proto.offsetName = function (this: Zoned, type) {
        return getFormatter(this.$x.$timezone, type)
            .formatToParts(this.valueOf())
            .find((part) => part.type === "timeZoneName")?.value;
    };

    function parseInZone(input?: ConfigType, formatOrTimezone?: string, zone?: string) {
        const timezone = zone ?? formatOrTimezone ?? defaultTimezone;
        if (typeof input !== "string") {
            return dayjs(input).tz(timezone);
        }
        const parsed = dayjs.utc(input, zone === undefined ? undefined : formatOrTimezone);
        if (!parsed.isValid()) {
            return parsed;
        }
        const wallTime = parsed.valueOf();
        // The offset of the day before selects the first pass of a repeated hour, whatever the current time is.
        const guess = getZoneOffset(wallTime - 24 * 60 * millisecondsPerMinute, timezone);
        const instant = dayjs(toInstant(wallTime, guess, timezone));
        return instant.tz(timezone);
    }

    dayjs.tz = Object.assign(parseInZone, {
        guess: () => Intl.DateTimeFormat().resolvedOptions().timeZone,
        setDefault: (timezone?: string) => {
            defaultTimezone = timezone;
        },
    });
};

export default plugin;
