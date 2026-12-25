import { checkPattern, isList, repeatingWindow, STRATEGIES } from "@/server/maintenance/pattern";
import type { MaintenanceValues } from "@/server/repositories/maintenances";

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

function checkTimezone(timezone: unknown) {
    if (!timezone || timezone === "SAME_AS_SERVER") {
        return;
    }
    try {
        Intl.DateTimeFormat(undefined, { timeZone: String(timezone) });
    } catch {
        throw new Error("Invalid timezone");
    }
}

function readDate(value: unknown, name: string, isRequired: boolean) {
    if (value === null || value === undefined || value === "") {
        if (isRequired) {
            throw new Error(`Invalid ${name} date`);
        }
        return null;
    }
    const date = typeof value === "string" ? new Date(value) : null;
    if (typeof value !== "string" || !date || Number.isNaN(date.getTime()) || date.getFullYear() > 9999) {
        throw new Error(`Invalid ${name} date`);
    }
    return { text: value, time: date.getTime() };
}

function readDateRange([first, second]: ReadonlyArray<unknown>, isRequired: boolean) {
    const start = readDate(first, "start", isRequired);
    const end = readDate(second, "end", isRequired);
    if (start && end && end.time <= start.time) {
        throw new Error("End date must be after start date");
    }
    return { start_date: start?.text ?? null, end_date: end?.text ?? null };
}

function readTimeOfDay(time: unknown) {
    if (
        !isObject(time) ||
        !("hours" in time && "minutes" in time) ||
        !isWithin(time.hours, 0, 23) ||
        !isWithin(time.minutes, 0, 59)
    ) {
        throw new Error("Invalid maintenance time");
    }
    const sent = "seconds" in time ? time.seconds : undefined;
    const seconds = typeof sent === "number" || typeof sent === "string" ? sent : undefined;
    const parts = seconds ? [time.hours, time.minutes, seconds] : [time.hours, time.minutes];
    return parts.map((part) => String(part).padStart(2, "0")).join(":");
}

function readTimeRange(range: unknown) {
    if (!isList(range)) {
        throw new Error("Invalid maintenance time");
    }
    return { start_time: readTimeOfDay(range[0]), end_time: readTimeOfDay(range[1]) };
}

function checkDays(strategy: string, { intervalDay, weekdays, daysOfMonth }: MaintenanceInput) {
    if (strategy === "recurring-interval" && !isWithin(Number(intervalDay), 1, 3650)) {
        throw new Error("Invalid interval");
    }
    if (
        strategy === "recurring-weekday" &&
        !(isList(weekdays) && weekdays.length > 0 && weekdays.every((day) => isWithin(day, 0, 6)))
    ) {
        throw new Error("Invalid weekdays");
    }
    if (
        strategy === "recurring-day-of-month" &&
        !(
            isList(daysOfMonth) &&
            daysOfMonth.length > 0 &&
            daysOfMonth.every((day) => isWithin(day, 1, 31) || day === "lastDay1")
        )
    ) {
        throw new Error("Invalid days of month");
    }
}

/** The columns that only a repeating maintenance has. The others keep what is stored in them. */
function readRepetition(strategy: string, input: MaintenanceInput): MaintenanceValues {
    if (strategy === "cron") {
        const minutes = Number(input.durationMinutes);
        if (!isWithin(minutes, 1, 24 * 60)) {
            throw new Error("Invalid duration");
        }
        if (typeof input.cron !== "string") {
            throw new Error("Invalid cron");
        }
        checkPattern(input.cron);
        return { cron: input.cron, duration: minutes * 60 };
    }
    if (!strategy.startsWith("recurring-")) {
        return {};
    }
    const times = readTimeRange(input.timeRange);
    checkDays(strategy, input);
    const days = { weekdays: JSON.stringify(input.weekdays), days_of_month: JSON.stringify(input.daysOfMonth) };
    const window = repeatingWindow({ strategy, ...times, ...days });
    if (!window || window.duration <= 0) {
        throw new Error("Invalid duration");
    }
    checkPattern(window.cron);
    return { ...times, ...days, ...window };
}

/** Reads what a client sends for a new or a changed maintenance. It throws an error with the message for the client. */
export function readMaintenanceInput(sent: unknown): MaintenanceValues {
    if (!isObject(sent)) {
        throw new Error("Invalid maintenance");
    }
    const input: MaintenanceInput = sent;
    const { title, description, strategy, active, dateRange, timezoneOption } = input;
    if (typeof title !== "string" || !title.trim() || title.length > 150) {
        throw new Error("Invalid title");
    }
    if (typeof description !== "string" || !isList(dateRange)) {
        throw new Error("Invalid maintenance");
    }
    if (typeof strategy !== "string" || !STRATEGIES.has(strategy)) {
        throw new Error("Invalid strategy");
    }
    if (typeof active !== "boolean" && active !== 0 && active !== 1) {
        throw new Error("Invalid active state");
    }
    checkTimezone(timezoneOption);
    return {
        title,
        description,
        strategy,
        active,
        interval_day: input.intervalDay,
        timezone: timezoneOption,
        ...readDateRange(dateRange, strategy === "single"),
        ...readRepetition(strategy, input),
    };
}
