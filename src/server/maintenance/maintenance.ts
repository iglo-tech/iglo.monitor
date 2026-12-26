import { Cron } from "croner";
import dayjs from "dayjs";
import type { Dayjs } from "dayjs";
import * as Effect from "effect/Effect";
import { SQL_DATETIME_FORMAT } from "@/constants";
import { log } from "@/server/logger";
import { readList, readTime, repeatingWindow, STRATEGIES, windowLength } from "@/server/maintenance/pattern";
import type { MaintenanceRow, MaintenanceValues } from "@/server/repositories/maintenances";
import { errorMessage } from "@/server/services/error-message";
import { isTimeOfDay, parseTimeObject } from "@/util/time";

/** What the jobs of a maintenance need from the service that runs it. */
export interface MaintenanceHost {
    readonly serverTimezone: Effect.Effect<string, Error>;
    /** Sends the list of maintenances to the pages of an account. */
    publish(userID: number): Effect.Effect<unknown>;
    /** Stores the start of a window that a job opened, and gets the start before it. */
    saveOpening(id: number, start: string, previous: unknown): Effect.Effect<void, Error>;
    /** Runs the work of a job or timer. */
    run(work: Effect.Effect<void, Error>): Promise<void>;
}

/** An imported row can hold a number instead of a text. */
type StoredDate = string | number | null | undefined;

interface Timeslot {
    readonly startDate: string;
    readonly endDate: string;
}

interface DateRange {
    readonly start: Dayjs | null;
    readonly end: Dayjs | null;
}

type Status = "inactive" | "scheduled" | "under-maintenance" | "ended" | "unknown";

/** The state of a maintenance that is not stored. */
interface Schedule {
    /** Opens the windows. */
    job?: Cron;
    /** Announces the end of a single window. */
    endJob?: Cron;
    /** Ends the open window of a repeating maintenance. */
    durationTimeout?: ReturnType<typeof setTimeout>;
    status?: Status;
    /** The timezone that the jobs were made for. */
    timezone?: string;
    /** Why the maintenance does not run. */
    startError?: string;
    /** Changes with every start and stop, so that work of an earlier start notices that it is outdated. */
    generation?: number;
    isHeld?: boolean;
    hasMissedTick?: boolean;
    /** The draft has a pattern that is not logged yet. */
    hasNewPattern?: boolean;
}

/** One maintenance: its stored values, its windows, and the jobs that open and close them. */
export class Maintenance {
    declare id: number;
    declare user_id: number;
    declare title: string;
    declare description: string;
    declare active: boolean | number;
    declare strategy: string;
    declare start_date: StoredDate;
    declare end_date: StoredDate;
    declare start_time: string;
    declare end_time: string;
    declare weekdays: string | null | undefined;
    declare days_of_month: string | null | undefined;
    declare interval_day: number;
    declare cron: string | null | undefined;
    declare timezone: string | null | undefined;
    /** In seconds. */
    declare duration: number;
    declare last_start_date: StoredDate;
    declare modelMeta: Schedule;

    constructor() {
        Object.defineProperty(this, "modelMeta", { value: {}, writable: true, enumerable: false });
    }

    import(values: Partial<MaintenanceRow>) {
        return Object.assign(this, values);
    }

    /** Takes what a client sent, with the pattern that was made from it. */
    importInput(values: MaintenanceValues) {
        this.import(values);
        this.modelMeta.hasNewPattern = this.isRepeatingByTime;
    }

    export(): MaintenanceValues {
        const values: MaintenanceValues = Object.fromEntries(Object.entries(this));
        return values;
    }

    get isRepeatingByTime() {
        return String(this.strategy).startsWith("recurring-");
    }

    /** What clients see. */
    toJSON(serverTimezone: string) {
        const status = this.getStatus(serverTimezone);
        // Only a recurring maintenance uses its times. It must not get others when it is saved again, and neither must
        // one with an unknown strategy, because the user can make it a recurring one.
        const needsTimes = this.isRepeatingByTime || !STRATEGIES.has(this.strategy);
        const readableTime = (time: string) => {
            if (isTimeOfDay(time)) {
                return parseTimeObject(time);
            }
            return needsTimes ? null : parseTimeObject("");
        };
        const shown = {
            id: this.id,
            title: this.title,
            description: this.description,
            strategy: this.strategy,
            intervalDay: this.interval_day,
            active: Boolean(this.active),
            dateRange: this.end_date ? [this.start_date || null, this.end_date] : [this.start_date || null],
            timeRange: [readableTime(this.start_time), readableTime(this.end_time)],
            weekdays: readList(this.weekdays),
            daysOfMonth: readList(this.days_of_month),
            timeslotList: this.getTimeslotList(serverTimezone, status),
            cron: this.cron,
            // Without a schedule that repeats there is no duration, and JSON writes its minutes as `null`.
            duration: this.duration as number | null | undefined,
            durationMinutes: Math.trunc(Number(this.duration) / 60) as number | null,
            timezone: this.getTimezone(serverTimezone),
            // The choice in the form, which can be "SAME_AS_SERVER".
            timezoneOption: this.timezone,
            timezoneOffset: this.getTimezoneOffset(serverTimezone),
            status,
        };
        const { startError } = this.modelMeta;
        return startError ? { ...shown, startError } : shown;
    }

    /** The running and the next window. */
    getTimeslotList(serverTimezone: string, status: string) {
        if (this.strategy === "manual") {
            return [];
        }
        if (this.strategy === "single") {
            return this.getScheduleError() ? [] : [{ startDate: this.start_date, endDate: this.end_date }];
        }
        const { job } = this.modelMeta;
        if (!job) {
            return [];
        }
        // A window whose opening was skipped, for example before the range began, is not running.
        const running = status === "under-maintenance" ? this.getRunningTimeslot(serverTimezone, job) : null;
        const list = running ? [this.clipTimeslot(this.getDateRange(serverTimezone), running)] : [];
        const next = this.getNextTimeslot(serverTimezone, job);
        return next ? [...list, next] : list;
    }

    /** The window of a recurring maintenance that starts at this instant. A clock change can move its end. */
    getTimeslot(serverTimezone: string, startDate: Date): Timeslot {
        const timezone = this.getTimezone(serverTimezone);
        const start = dayjs(startDate);
        const { hour, minute } = readTime(this.end_time);
        const endJob = new Cron(`${minute} ${hour} * * *`, { timezone, paused: true });
        let end = dayjs(endJob.nextRun(start.toDate()));
        endJob.stop();

        // Croner skips to the next day when a clock change moves the start past the end. A clock change alone moves the
        // end by two hours at most.
        // An old row can have equal start and end times, which means a whole day.
        const length = windowLength(this);
        if (length > 0 && end.diff(start, "second") > length + 2 * 3600) {
            end = start.add(length, "second");
        }

        return { startDate: start.toISOString(), endDate: end.toISOString() };
    }

    /**
     * What is wrong with a date or time that this maintenance needs, or null. New ones are checked before they are
     * stored, but a row can also be imported or changed by hand.
     */
    getScheduleError() {
        const isReadable = (value: StoredDate) => (value ? dayjs.utc(value).isValid() : this.strategy !== "single");
        if (!STRATEGIES.has(this.strategy)) {
            return "Invalid strategy";
        }
        if (this.strategy === "manual") {
            return null;
        }
        if (!isReadable(this.start_date)) {
            return "Invalid start date";
        }
        if (!isReadable(this.end_date)) {
            return "Invalid end date";
        }
        const isTimed = !this.isRepeatingByTime || [this.start_time, this.end_time].every(isTimeOfDay);
        return isTimed ? null : "Invalid maintenance time";
    }

    /** The dates that limit the windows, or null where the range is open. */
    getDateRange(serverTimezone: string): DateRange {
        const timezone = this.getTimezone(serverTimezone);
        const parse = (value: StoredDate) => {
            const date = value ? dayjs.tz(value, timezone) : null;
            return date?.isValid() ? date : null;
        };
        return { start: parse(this.start_date), end: parse(this.end_date) };
    }

    clipTimeslot(range: DateRange, { startDate, endDate }: Timeslot): Timeslot {
        return {
            startDate: range.start?.isAfter(startDate) ? range.start.toISOString() : startDate,
            endDate: range.end?.isBefore(endDate) ? range.end.toISOString() : endDate,
        };
    }

    getNextTimeslot(serverTimezone: string, job: Cron) {
        const range = this.getDateRange(serverTimezone);
        // The job of an interval runs daily, so days off are skipped here.
        const dueDate = this.getDueDate(serverTimezone);
        const dueFrom = dueDate ? dayjs.tz(`${dueDate} 00:00:00`, this.getTimezone(serverTimezone)) : null;
        const earliest = Math.max(range.start?.valueOf() ?? 0, dueFrom?.valueOf() ?? 0);
        // Croner looks for runs after the given time, and a window may open at the earliest one.
        const nextRun = job.nextRun(new Date(Math.max(Date.now(), earliest - 1)));
        if (!nextRun || (range.end && !range.end.isAfter(nextRun))) {
            return null;
        }
        const timeslot = this.isRepeatingByTime
            ? this.getTimeslot(serverTimezone, nextRun)
            : {
                  startDate: nextRun.toISOString(),
                  endDate: dayjs(nextRun).add(this.duration, "second").toISOString(),
              };
        return this.clipTimeslot(range, timeslot);
    }

    /** The first local date on which the interval allows another window, or null if every date is allowed. */
    getDueDate(serverTimezone: string) {
        if (this.strategy !== "recurring-interval" || this.interval_day === 1 || !this.last_start_date) {
            return null;
        }
        const lastStart = dayjs.utc(this.last_start_date);
        if (!lastStart.isValid()) {
            return null;
        }
        const lastDate = lastStart.tz(this.getTimezone(serverTimezone)).format("YYYY-MM-DD");
        return dayjs.utc(lastDate).add(this.interval_day, "day").format("YYYY-MM-DD");
    }

    /** Whether the interval allows a window, or has already opened it. */
    isWindowDue(serverTimezone: string, start: Dayjs) {
        const dueDate = this.getDueDate(serverTimezone);
        return (
            !dueDate ||
            start.tz(this.getTimezone(serverTimezone)).format("YYYY-MM-DD") >= dueDate ||
            !dayjs.utc(this.last_start_date).isBefore(start)
        );
    }

    /**
     * Counts the interval from a window that is resumed instead of opened by the job, unless its start is known.
     * @returns True if the start was set
     */
    recordResumedWindow(startDate: string) {
        const start = dayjs.utc(startDate);
        const lastStart = this.last_start_date ? dayjs.utc(this.last_start_date) : null;
        if (this.strategy !== "recurring-interval" || (lastStart && !lastStart.isBefore(start))) {
            return false;
        }
        this.last_start_date = start.format(SQL_DATETIME_FORMAT);
        return true;
    }

    /** Keeps the jobs of a draft from doing anything until it is stored. It may be refused, and a new one has no ID. */
    hold() {
        this.modelMeta.isHeld = true;
    }

    /**
     * Lets the jobs work, and logs what the start did.
     * @returns True if one was due meanwhile. Then the maintenance has to be started again to make up for it.
     */
    release() {
        const { hasMissedTick, hasNewPattern, status } = this.modelMeta;
        this.modelMeta.isHeld = false;
        if (hasNewPattern) {
            this.#logNewPattern();
        }
        // The second start logs the window itself, if it is still open.
        if (status === "under-maintenance" && !hasMissedTick) {
            this.#logOpening();
        }
        return Boolean(hasMissedTick);
    }

    #logNewPattern() {
        log.info("maintenance", `Generate cron for maintenance id: ${this.id}`);
    }

    #logOpening() {
        log.info("maintenance", `Maintenance id: ${this.id} is under maintenance now`);
    }

    /** Wraps the work of a job or timer of this start. It does nothing once the maintenance is stopped. */
    #whileCurrent(host: MaintenanceHost, work: Effect.Effect<void, Error>) {
        const { generation } = this.modelMeta;
        const current = Effect.suspend(() => {
            if (this.modelMeta.isHeld) {
                this.modelMeta.hasMissedTick = true;
                return Effect.void;
            }
            return this.#isCurrent(generation) ? work : Effect.void;
        });
        return () => host.run(current);
    }

    #isCurrent(generation: number | undefined) {
        return Boolean(this.active) && this.modelMeta.generation === generation;
    }

    /**
     * Starts the jobs, and opens a window that is already running without publishing it. `modelMeta.startError` says why
     * an invalid schedule does not run.
     * @returns True if this changed the last start, which the caller has to save
     */
    start(host: MaintenanceHost, serverTimezone: string) {
        this.stop();
        if (!this.active) {
            return false;
        }
        let timezone = this.getTimezone(serverTimezone);
        this.modelMeta.timezone = timezone;

        const scheduleError = this.getScheduleError();
        if (scheduleError) {
            this.modelMeta.startError = scheduleError;
            log.error("maintenance", `Maintenance id: ${this.id ?? "new"} does not run: ${scheduleError}`);
            return false;
        }

        if (this.end_date && dayjs().isAfter(dayjs.tz(this.end_date, timezone))) {
            return false;
        }

        log.debug("maintenance", `Run maintenance id: ${this.id ?? "new"}`);

        // Rows from before 1.21.2 have no pattern.
        if (!this.cron) {
            this.generateCron();
            if (!this.timezone) {
                this.timezone = "UTC";
                timezone = this.timezone;
                this.modelMeta.timezone = timezone;
            }
        }

        if (this.strategy === "manual") {
            return false;
        }
        if (this.strategy === "single") {
            this.#scheduleSingleWindow(host, timezone);
            return false;
        }
        if (this.cron === null || this.cron === undefined) {
            log.error("maintenance", `Maintenance id: ${this.id ?? "new"} has no cron`);
            return false;
        }
        try {
            return this.#scheduleWindows(host, this.cron, timezone);
        } catch (error) {
            this.stop();
            this.modelMeta.startError = errorMessage(error);
            log.error("maintenance", `Error in maintenance id: ${this.id ?? "new"}`);
            log.error("maintenance", `Cron: ${this.cron}`);
            log.error("maintenance", error);
            return false;
        }
    }

    #scheduleSingleWindow(host: MaintenanceHost, timezone: string) {
        const start = dayjs.tz(this.start_date, timezone);
        const end = dayjs.tz(this.end_date, timezone);
        if (dayjs().isBefore(start)) {
            const begin = Effect.suspend(() => {
                delete this.modelMeta.job;
                this.#logOpening();
                return host.publish(this.user_id);
            });
            this.modelMeta.job = new Cron(start.toISOString(), { timezone: "UTC" }, this.#whileCurrent(host, begin));
        }
        const finish = Effect.suspend(() => {
            delete this.modelMeta.endJob;
            log.info("maintenance", `Maintenance id: ${this.id} has ended`);
            return host.publish(this.user_id);
        });
        this.modelMeta.endJob = new Cron(end.toISOString(), { timezone: "UTC" }, this.#whileCurrent(host, finish));
    }

    #scheduleWindows(host: MaintenanceHost, cron: string, timezone: string) {
        this.modelMeta.status = "scheduled";
        const { generation } = this.modelMeta;

        const openDueWindow = (serverTimezone: string) => {
            // The job can be late, for example after the host was suspended.
            const running = this.getRunningTimeslot(serverTimezone, job);
            if (!running) {
                log.debug("maintenance", `Maintenance id: ${this.id} has no window now, skipping start event`);
                return Effect.void;
            }
            // The maintenance may have been stopped while the timezone was read.
            if (!this.#isCurrent(generation) || !this.#openWindow(host, running.endDate, serverTimezone)) {
                return Effect.void;
            }
            // An interval counts from the date on which the window started, also if the job runs after midnight.
            const previous = this.last_start_date;
            const start = dayjs.utc(running.startDate).format(SQL_DATETIME_FORMAT);
            this.last_start_date = start;
            // Slow clients must not delay the write.
            return Effect.all([host.saveOpening(this.id, start, previous), host.publish(this.user_id)], {
                concurrency: "unbounded",
                discard: true,
            });
        };

        const isInterval = this.strategy === "recurring-interval";
        const { start } = isInterval ? this.getDateRange(timezone) : { start: null };
        const job = new Cron(
            cron,
            {
                timezone,
                // Croner only looks for runs after startAt, so a window that opens with the range needs an earlier one.
                startAt: start?.subtract(1, "millisecond").toISOString(),
                // Stored patterns such as "5/15 * * * *" were valid before Croner 10.
                sloppyRanges: !isInterval,
            },
            this.#whileCurrent(host, Effect.flatMap(this.readTimezone(host.serverTimezone), openDueWindow))
        );
        this.modelMeta.job = job;

        const running = this.getRunningTimeslot(timezone, job);
        if (!running) {
            return false;
        }
        log.debug("maintenance", `Maintenance id: ${this.id ?? "new"} is in a window that ends at ${running.endDate}`);
        return this.#openWindow(host, running.endDate, timezone) && this.recordResumedWindow(running.startDate);
    }

    /**
     * Opens a window and sets the timer that ends it.
     * @returns False if nothing is left of the window, or if the maintenance is outside its date range
     */
    #openWindow(host: MaintenanceHost, endDate: string, serverTimezone: string) {
        const timezone = this.getTimezone(serverTimezone);
        const now = dayjs();
        const windowEnd = dayjs(endDate);
        const lastEnd = this.end_date ? dayjs.tz(this.end_date, timezone) : windowEnd;
        const remaining = Math.min(windowEnd.diff(now), lastEnd.diff(now));
        if (remaining <= 0 || (this.start_date && now.isBefore(dayjs.tz(this.start_date, timezone)))) {
            return false;
        }

        if (!this.modelMeta.isHeld) {
            this.#logOpening();
        }
        this.modelMeta.status = "under-maintenance";
        clearTimeout(this.modelMeta.durationTimeout);
        const close = this.#whileCurrent(
            host,
            Effect.suspend(() => {
                this.modelMeta.status = "scheduled";
                delete this.modelMeta.durationTimeout;
                return host.publish(this.user_id);
            })
        );
        this.modelMeta.durationTimeout = setTimeout(() => void close(), remaining);
        return true;
    }

    /** The window that is open now, or null. */
    getRunningTimeslot(serverTimezone: string, job: Cron): Timeslot | null {
        const current = dayjs();
        const window = this.#getLastWindow(serverTimezone, job, current);
        if (
            !window ||
            current.isBefore(window.start) ||
            !current.isBefore(window.end) ||
            !this.isWindowDue(serverTimezone, window.start)
        ) {
            return null;
        }
        const range = this.getDateRange(serverTimezone);
        if (range.start?.isAfter(current) || range.end?.isBefore(current)) {
            return null;
        }
        return { startDate: window.start.toISOString(), endDate: window.end.toISOString() };
    }

    /** The window that started last, or a recurring one that comes next. The end is invalid if the length is. */
    #getLastWindow(serverTimezone: string, job: Cron, current: Dayjs) {
        if (!this.isRepeatingByTime) {
            // Windows can overlap. All are equally long, so the one that started last also ends last.
            const lastRun = job.previousRuns(1, current.add(1, "millisecond").toDate()).at(0);
            return lastRun ? { start: dayjs(lastRun), end: dayjs(lastRun).add(this.duration, "second") } : null;
        }
        const windowFrom = (run: Date) => ({
            start: dayjs(run),
            end: dayjs(this.getTimeslot(serverTimezone, run).endDate),
        });
        const previousRun = job.nextRun(current.subtract(25, "hour").toDate());
        if (!previousRun) {
            return null;
        }
        const previous = windowFrom(previousRun);
        if (previous.end.isAfter(current)) {
            return previous;
        }
        const nextRun = job.nextRun(previous.start.add(1, "millisecond").toDate());
        return nextRun ? windowFrom(nextRun) : null;
    }

    stop() {
        this.modelMeta.generation = (this.modelMeta.generation ?? 0) + 1;
        this.modelMeta.job?.stop();
        this.modelMeta.endJob?.stop();
        if (this.modelMeta.durationTimeout) {
            clearTimeout(this.modelMeta.durationTimeout);
        }
        delete this.modelMeta.job;
        delete this.modelMeta.endJob;
        delete this.modelMeta.durationTimeout;
        delete this.modelMeta.status;
        delete this.modelMeta.startError;
        delete this.modelMeta.hasMissedTick;
    }

    isUnderMaintenance(serverTimezone: string) {
        return this.getStatus(serverTimezone) === "under-maintenance";
    }

    /** The timezone that was chosen for this maintenance, or null if it follows the server. */
    #getOwnTimezone() {
        if (!this.timezone || this.timezone === "SAME_AS_SERVER") {
            return null;
        }
        try {
            Intl.DateTimeFormat(undefined, { timeZone: this.timezone });
            return this.timezone;
        } catch {
            log.warn("maintenance", `Invalid legacy timezone ${this.timezone}; using server timezone`);
            return null;
        }
    }

    getTimezone(serverTimezone: string) {
        return this.#getOwnTimezone() ?? serverTimezone;
    }

    /** Asks for the timezone of the server only if this maintenance follows it, because the answer can fail. */
    readTimezone<E>(serverTimezone: Effect.Effect<string, E>): Effect.Effect<string, E> {
        return Effect.suspend(() => {
            const own = this.#getOwnTimezone();
            return own === null ? serverTimezone : Effect.succeed(own);
        });
    }

    getTimezoneOffset(serverTimezone: string) {
        return dayjs.tz(dayjs(), this.getTimezone(serverTimezone)).format("Z");
    }

    /** The status if no date decides it, so that no timezone is needed, or null. */
    getUndatedStatus(): string | null {
        if (!this.active) {
            return "inactive";
        }
        if (this.strategy === "manual") {
            return "under-maintenance";
        }
        // It must not silence alerts at a time that nobody chose.
        if (this.getScheduleError()) {
            return "unknown";
        }
        return this.start_date || this.end_date ? null : (this.modelMeta.status ?? "unknown");
    }

    getStatus(serverTimezone: string): string {
        const undated = this.getUndatedStatus();
        if (undated !== null) {
            return undated;
        }
        if (this.start_date && dayjs().isBefore(dayjs.tz(this.start_date, this.getTimezone(serverTimezone)))) {
            return "scheduled";
        }
        if (this.end_date && dayjs().isAfter(dayjs.tz(this.end_date, this.getTimezone(serverTimezone)))) {
            return "ended";
        }
        if (this.strategy === "single") {
            return "under-maintenance";
        }
        return this.modelMeta.status ?? "unknown";
    }

    generateCron() {
        if (this.modelMeta.isHeld) {
            this.modelMeta.hasNewPattern = true;
        } else {
            this.#logNewPattern();
        }
        if (this.isRepeatingByTime) {
            Object.assign(this, repeatingWindow(this));
        } else if (this.strategy !== "cron") {
            this.cron = "";
        }
    }
}
