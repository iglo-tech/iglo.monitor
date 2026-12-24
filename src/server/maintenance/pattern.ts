import { Cron } from "croner";

export const STRATEGIES: ReadonlySet<unknown> = new Set([
    "manual",
    "single",
    "cron",
    "recurring-interval",
    "recurring-weekday",
    "recurring-day-of-month",
]);

export interface RepeatingTimes {
    readonly strategy: string;
    readonly start_time: string;
    readonly end_time: string;
    readonly weekdays?: string | null;
    readonly days_of_month?: string | null;
}

export const isList = (value: unknown): value is Array<unknown> => Array.isArray(value);

/** Reads a stored list. One that cannot be read counts as empty, so it never runs a job. */
export function readList(stored: string | null | undefined) {
    try {
        const list: unknown = stored ? JSON.parse(stored) : [];
        return isList(list) ? list : [];
    } catch {
        return [];
    }
}

export function readTime(time: string) {
    const [hour, minute] = time.split(":").map(Number);
    return { hour, minute };
}

/** The length of a window in seconds. One that ends before it starts goes on until the next day. */
export function windowLength({ start_time, end_time }: Pick<RepeatingTimes, "start_time" | "end_time">) {
    const start = readTime(start_time);
    const end = readTime(end_time);
    const length = (end.hour * 60 + end.minute - start.hour * 60 - start.minute) * 60;
    return length < 0 ? length + 24 * 3600 : length;
}

const sorted = (stored: string | null | undefined) => readList(stored).sort((a, b) => Number(a) - Number(b));

/** The days on which a job looks for a window. An interval looks daily and skips the days off itself. */
function daysOf({ strategy, weekdays, days_of_month }: RepeatingTimes) {
    if (strategy === "recurring-weekday") {
        return `* * ${sorted(weekdays).join(",")}`;
    }
    if (strategy === "recurring-day-of-month") {
        // Of the last days of a month, a pattern can name only the very last one.
        const days = sorted(days_of_month)
            .filter((day) => day === "lastDay1" || !String(day).startsWith("lastDay"))
            .map((day) => (day === "lastDay1" ? "L" : String(day)));
        return `${[...new Set(days)].join(",")} * *`;
    }
    return strategy === "recurring-interval" ? " * * *" : null;
}

/** The pattern and the length of a recurring window, or null for a strategy that nobody knows. */
export function repeatingWindow(times: RepeatingTimes) {
    const days = daysOf(times);
    if (days === null) {
        return null;
    }
    const { hour, minute } = readTime(times.start_time);
    return { cron: `${minute} ${hour} ${days}`, duration: windowLength(times) };
}

/** Throws an error that names what is wrong with the pattern. */
export function checkPattern(cron: string) {
    new Cron(cron, { sloppyRanges: true }, () => {}).stop();
}
