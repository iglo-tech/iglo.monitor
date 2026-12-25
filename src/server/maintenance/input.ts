import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { checkPattern, isList, repeatingWindow, STRATEGIES } from "@/server/maintenance/pattern";
import type { RepeatingTimes } from "@/server/maintenance/pattern";
import type { MaintenanceValues } from "@/server/repositories/maintenances";
import { errorMessage } from "@/server/services/error-message";

/** What a client sent for a maintenance is refused. The client reads the message. */
export class MaintenanceRefused extends Schema.TaggedError<MaintenanceRefused>()("MaintenanceRefused", {
    message: Schema.String,
}) {}

const refuse = (message: string) => new MaintenanceRefused({ message });

const checkCron = (cron: string) =>
    Effect.try({ try: () => checkPattern(cron), catch: (cause) => refuse(errorMessage(cause)) });

/** What the form sends. Nothing of it is checked yet. */
interface MaintenanceInput {
    readonly title?: unknown;
    readonly description?: unknown;
    readonly strategy?: unknown;
    readonly active?: unknown;
    readonly intervalDay?: unknown;
    readonly timezoneOption?: unknown;
    readonly dateRange?: unknown;
    readonly timeRange?: unknown;
    readonly weekdays?: unknown;
    readonly daysOfMonth?: unknown;
    readonly durationMinutes?: unknown;
    readonly cron?: unknown;
}

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;
const isWithin = (value: unknown, min: number, max: number): value is number =>
    typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;

const checkTimezone = Effect.fnUntraced(function* (timezone: unknown): Effect.fn.Return<void, MaintenanceRefused> {
    if (!timezone || timezone === "SAME_AS_SERVER") {
        return;
    }
    yield* Effect.try({
        try: () => new Intl.DateTimeFormat(undefined, { timeZone: String(timezone) }),
        catch: () => refuse("Invalid timezone"),
    });
});

const readDate = Effect.fnUntraced(function* (
    value: unknown,
    name: string,
    isRequired: boolean
): Effect.fn.Return<{ readonly text: string; readonly time: number } | null, MaintenanceRefused> {
    if (value === null || value === undefined || value === "") {
        if (isRequired) {
            return yield* refuse(`Invalid ${name} date`);
        }
        return null;
    }
    const date = typeof value === "string" ? new Date(value) : null;
    if (typeof value !== "string" || !date || Number.isNaN(date.getTime()) || date.getFullYear() > 9999) {
        return yield* refuse(`Invalid ${name} date`);
    }
    return { text: value, time: date.getTime() };
});

const readDateRange = Effect.fnUntraced(function* (
    [first, second]: ReadonlyArray<unknown>,
    isRequired: boolean
): Effect.fn.Return<MaintenanceValues, MaintenanceRefused> {
    const start = yield* readDate(first, "start", isRequired);
    const end = yield* readDate(second, "end", isRequired);
    if (start && end && end.time <= start.time) {
        return yield* refuse("End date must be after start date");
    }
    return { start_date: start?.text ?? null, end_date: end?.text ?? null };
});

const readTimeOfDay = Effect.fnUntraced(function* (time: unknown): Effect.fn.Return<string, MaintenanceRefused> {
    if (
        !isObject(time) ||
        !("hours" in time && "minutes" in time) ||
        !isWithin(time.hours, 0, 23) ||
        !isWithin(time.minutes, 0, 59)
    ) {
        return yield* refuse("Invalid maintenance time");
    }
    const sent = "seconds" in time ? time.seconds : undefined;
    const seconds = typeof sent === "number" || typeof sent === "string" ? sent : undefined;
    const parts = seconds ? [time.hours, time.minutes, seconds] : [time.hours, time.minutes];
    return parts.map((part) => String(part).padStart(2, "0")).join(":");
});

const readTimeRange = Effect.fnUntraced(function* (
    range: unknown
): Effect.fn.Return<Pick<RepeatingTimes, "start_time" | "end_time">, MaintenanceRefused> {
    if (!isList(range)) {
        return yield* refuse("Invalid maintenance time");
    }
    return { start_time: yield* readTimeOfDay(range[0]), end_time: yield* readTimeOfDay(range[1]) };
});

const checkDays = Effect.fnUntraced(function* (
    strategy: string,
    { intervalDay, weekdays, daysOfMonth }: MaintenanceInput
): Effect.fn.Return<void, MaintenanceRefused> {
    if (strategy === "recurring-interval" && !isWithin(Number(intervalDay), 1, 3650)) {
        return yield* refuse("Invalid interval");
    }
    if (
        strategy === "recurring-weekday" &&
        !(isList(weekdays) && weekdays.length > 0 && weekdays.every((day) => isWithin(day, 0, 6)))
    ) {
        return yield* refuse("Invalid weekdays");
    }
    if (
        strategy === "recurring-day-of-month" &&
        !(
            isList(daysOfMonth) &&
            daysOfMonth.length > 0 &&
            daysOfMonth.every((day) => isWithin(day, 1, 31) || day === "lastDay1")
        )
    ) {
        return yield* refuse("Invalid days of month");
    }
});

/** The columns that only a repeating maintenance has. The others keep what is stored in them. */
const readRepetition = Effect.fnUntraced(function* (
    strategy: string,
    input: MaintenanceInput
): Effect.fn.Return<MaintenanceValues, MaintenanceRefused> {
    if (strategy === "cron") {
        const minutes = Number(input.durationMinutes);
        if (!isWithin(minutes, 1, 24 * 60)) {
            return yield* refuse("Invalid duration");
        }
        if (typeof input.cron !== "string") {
            return yield* refuse("Invalid cron");
        }
        yield* checkCron(input.cron);
        return { cron: input.cron, duration: minutes * 60 };
    }
    if (!strategy.startsWith("recurring-")) {
        return {};
    }
    const times = yield* readTimeRange(input.timeRange);
    yield* checkDays(strategy, input);
    const days = { weekdays: JSON.stringify(input.weekdays), days_of_month: JSON.stringify(input.daysOfMonth) };
    const window = repeatingWindow({ strategy, ...times, ...days });
    if (!window || window.duration <= 0) {
        return yield* refuse("Invalid duration");
    }
    yield* checkCron(window.cron);
    return { ...times, ...days, ...window };
});

/** Reads what a client sends for a new or a changed maintenance. It fails with the message for the client. */
export const readMaintenanceInput = Effect.fnUntraced(function* (
    sent: unknown
): Effect.fn.Return<MaintenanceValues, MaintenanceRefused> {
    if (!isObject(sent)) {
        return yield* refuse("Invalid maintenance");
    }
    const input: MaintenanceInput = sent;
    const { title, description, strategy, active, dateRange, timezoneOption } = input;
    if (typeof title !== "string" || !title.trim() || title.length > 150) {
        return yield* refuse("Invalid title");
    }
    if (typeof description !== "string" || !isList(dateRange)) {
        return yield* refuse("Invalid maintenance");
    }
    if (typeof strategy !== "string" || !STRATEGIES.has(strategy)) {
        return yield* refuse("Invalid strategy");
    }
    if (typeof active !== "boolean" && active !== 0 && active !== 1) {
        return yield* refuse("Invalid active state");
    }
    yield* checkTimezone(timezoneOption);
    return {
        title,
        description,
        strategy,
        active,
        interval_day: input.intervalDay,
        timezone: timezoneOption,
        ...(yield* readDateRange(dateRange, strategy === "single")),
        ...(yield* readRepetition(strategy, input)),
    };
});
