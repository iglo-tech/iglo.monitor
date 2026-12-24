// @ts-nocheck

import { SQLiteModel } from "@/server/sqlite-model";
import { isTimeOfDay, parseTimeObject, parseTimeFromTimeObject } from "@/util/time";
import { log } from "@/server/logger";
import { MaintenanceRepository } from "@/server/repositories/maintenances";
import { SQL_DATETIME_FORMAT } from "@/constants";
import dayjs from "dayjs";
import { Cron } from "croner";

const STRATEGIES = new Set([
    "manual",
    "single",
    "cron",
    "recurring-interval",
    "recurring-weekday",
    "recurring-day-of-month",
]);

class Maintenance extends SQLiteModel {
    declare id: number;
    declare user_id: number;
    declare active: boolean | number;
    declare last_start_date: string | null;
    declare modelMeta: {
        job?: Cron;
        timezone?: string;
        startError?: string;
        isHeld?: boolean;
        hasMissedTick?: boolean;
        hasNewPattern?: boolean;
    };

    constructor() {
        super();
        Object.defineProperty(this, "modelMeta", { value: {}, writable: true, enumerable: false });
    }

    /**
     * Serialize the maintenance window for the dashboard.
     * @returns {Promise<object>} Object ready to parse
     */
    async toJSON(server) {
        let dateRange = [];
        if (this.start_date) {
            dateRange.push(this.start_date);
        } else {
            dateRange.push(null);
        }

        if (this.end_date) {
            dateRange.push(this.end_date);
        }

        // Only a recurring maintenance uses its times. It must not get others when it is saved again, and neither must
        // one with an unknown strategy, because the user can make it a recurring one.
        const needsTimes = String(this.strategy).startsWith("recurring-") || !STRATEGIES.has(this.strategy);
        const timeRange = [this.start_time, this.end_time].map((time) =>
            isTimeOfDay(time) ? parseTimeObject(time) : needsTimes ? null : parseTimeObject("")
        );

        let obj = {
            id: this.id,
            title: this.title,
            description: this.description,
            strategy: this.strategy,
            intervalDay: this.interval_day,
            active: !!this.active,
            dateRange: dateRange,
            timeRange: timeRange,
            weekdays: this.parseList(this.weekdays),
            daysOfMonth: this.parseList(this.days_of_month),
            timeslotList: [],
            cron: this.cron,
            duration: this.duration,
            durationMinutes: parseInt(this.duration / 60),
            timezone: await this.getTimezone(server), // Only valid timezone
            timezoneOption: this.timezone, // Mainly for dropdown menu, because there is a option "SAME_AS_SERVER"
            timezoneOffset: await this.getTimezoneOffset(server),
            status: await this.getStatus(server),
        };

        if (this.modelMeta.startError) {
            obj.startError = this.modelMeta.startError;
        }

        if (this.strategy === "manual") {
            // Do nothing, no timeslots
        } else if (this.strategy === "single") {
            if (!this.getScheduleError()) {
                obj.timeslotList.push({
                    startDate: this.start_date,
                    endDate: this.end_date,
                });
            }
        } else {
            // Should be cron or recurring here
            if (this.modelMeta.job) {
                // A window whose opening was skipped, for example before the range began, is not running.
                const runningTimeslot =
                    obj.status === "under-maintenance" ? await this.getRunningTimeslot(server) : null;

                if (runningTimeslot) {
                    obj.timeslotList.push(this.clipTimeslot(await this.getDateRange(server), runningTimeslot));
                }

                const nextTimeslot = await this.getNextTimeslot(server);
                if (nextTimeslot) {
                    obj.timeslotList.push(nextTimeslot);
                }
            }
        }

        if (!Array.isArray(obj.weekdays)) {
            obj.weekdays = [];
        }

        if (!Array.isArray(obj.daysOfMonth)) {
            obj.daysOfMonth = [];
        }

        return obj;
    }

    /**
     * Get a list of weekdays that the maintenance is active for
     * Monday=1, Tuesday=2 etc.
     * @returns {number[]} Array of active weekdays
     */
    getDayOfWeekList() {
        log.debug("timeslot", "List: " + this.weekdays);
        return this.parseList(this.weekdays).sort(function (a, b) {
            return a - b;
        });
    }

    /**
     * Get a list of days in month that maintenance is active for
     * @returns {number[]|string[]} Array of active days in month
     */
    getDayOfMonthList() {
        return this.parseList(this.days_of_month).sort(function (a, b) {
            return a - b;
        });
    }

    /**
     * Get the duration of maintenance in seconds
     * @returns {number} Duration of maintenance
     */
    calcDuration() {
        const [startHour, startMinute] = this.start_time.split(":").map(Number);
        const [endHour, endMinute] = this.end_time.split(":").map(Number);
        let duration = (endHour * 60 + endMinute - startHour * 60 - startMinute) * 60;
        // Add 24hours if it is across day
        if (duration < 0) {
            duration += 24 * 3600;
        }
        return duration;
    }

    /**
     * Resolve one recurring window against the timezone offset of that occurrence.
     * @param {Date|string} startDate Concrete start instant
     * @returns {Promise<{startDate: string, endDate: string}>} Concrete UTC timeslot
     */
    async getTimeslot(server, startDate) {
        const timezone = await this.getTimezone(server);
        const start = dayjs(startDate);
        const [hour, minute] = this.end_time.split(":").map(Number);
        const endJob = new Cron(`${minute} ${hour} * * *`, { timezone, paused: true });
        let end = dayjs(endJob.nextRun(start.toDate()));
        endJob.stop();

        // Croner skips to the next day when a clock change moves the start past the end. A clock change alone moves the
        // end by two hours at most.
        // An old row can have equal start and end times, which means a whole day.
        const duration = this.calcDuration();
        if (duration > 0 && end.diff(start, "second") > duration + 2 * 3600) {
            end = start.add(duration, "second");
        }

        return {
            startDate: start.toISOString(),
            endDate: end.toISOString(),
        };
    }

    /**
     * Find a date or time that this maintenance needs and nobody can read. New ones are checked before they are stored,
     * but a row can also be imported or changed by hand.
     * @returns {string|null} What is wrong, or null
     */
    getScheduleError() {
        const isReadable = (value) => (value ? dayjs.utc(value).isValid() : this.strategy !== "single");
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
        const isTimed = !this.strategy.startsWith("recurring-") || [this.start_time, this.end_time].every(isTimeOfDay);
        return isTimed ? null : "Invalid maintenance time";
    }

    /**
     * Read the effective date range in the timezone of the maintenance.
     * @returns {Promise<{start: dayjs.Dayjs|null, end: dayjs.Dayjs|null}>} Limits, null where the range is open
     */
    async getDateRange(server) {
        const timezone = await this.getTimezone(server);
        const parse = (value) => {
            const date = value ? dayjs.tz(value, timezone) : null;
            return date?.isValid() ? date : null;
        };
        return { start: parse(this.start_date), end: parse(this.end_date) };
    }

    /**
     * Cut a timeslot that crosses a limit of the date range.
     * @returns {{startDate: string, endDate: string}} The part inside the range
     */
    clipTimeslot(range, { startDate, endDate }) {
        return {
            startDate: range.start?.isAfter(startDate) ? range.start.toISOString() : startDate,
            endDate: range.end?.isBefore(endDate) ? range.end.toISOString() : endDate,
        };
    }

    /**
     * Get the next timeslot that starts inside the date range
     * @returns {Promise<{startDate: string, endDate: string}|null>} Next timeslot
     */
    async getNextTimeslot(server) {
        const range = await this.getDateRange(server);
        // The job of an interval runs daily, so days off are skipped here.
        const dueDate = await this.getDueDate(server);
        const dueFrom = dueDate && dayjs.tz(`${dueDate} 00:00:00`, await this.getTimezone(server));
        const earliest = Math.max(range.start?.valueOf() ?? 0, dueFrom?.valueOf() ?? 0);
        // Croner looks for runs after the given time, and a window may open at the earliest one.
        const nextRun = this.modelMeta.job.nextRun(new Date(Math.max(Date.now(), earliest - 1)));
        if (!nextRun || (range.end && !range.end.isAfter(nextRun))) {
            return null;
        }
        const timeslot = this.strategy.startsWith("recurring-")
            ? await this.getTimeslot(server, nextRun)
            : {
                  startDate: nextRun.toISOString(),
                  endDate: dayjs(nextRun).add(this.duration, "second").toISOString(),
              };
        return this.clipTimeslot(range, timeslot);
    }

    /**
     * Get the first local date on which the interval allows another window.
     * @returns {Promise<string|null>} Date in the timezone of the maintenance, null if every date is allowed
     */
    async getDueDate(server) {
        if (this.strategy !== "recurring-interval" || this.interval_day === 1 || !this.last_start_date) {
            return null;
        }
        const lastStart = dayjs.utc(this.last_start_date);
        if (!lastStart.isValid()) {
            return null;
        }
        const lastDate = lastStart.tz(await this.getTimezone(server)).format("YYYY-MM-DD");
        return dayjs.utc(lastDate).add(this.interval_day, "day").format("YYYY-MM-DD");
    }

    /**
     * Check whether the interval allows a window, or has already opened it.
     * @returns {Promise<boolean>} False on a day off
     */
    async isWindowDue(server, start) {
        const dueDate = await this.getDueDate(server);
        return (
            !dueDate ||
            start.tz(await this.getTimezone(server)).format("YYYY-MM-DD") >= dueDate ||
            !dayjs.utc(this.last_start_date).isBefore(start)
        );
    }

    /**
     * Legacy malformed relation lists are displayed as empty and never run a job.
     * @param {string|null} value JSON list from SQLite
     * @returns {Array} Parsed list
     */
    parseList(value) {
        try {
            const list = value ? JSON.parse(value) : [];
            return Array.isArray(list) ? list : [];
        } catch {
            return [];
        }
    }

    /**
     * Convert data from socket to model
     * @param {Model} model Model to fill in
     * @param {object} obj Data to fill model with
     * @returns {Promise<Model>} Filled model
     */
    static async jsonToModel(model, obj) {
        if (!obj || typeof obj !== "object") {
            throw new Error("Invalid maintenance");
        }

        if (typeof obj.title !== "string" || !obj.title.trim() || obj.title.length > 150) {
            throw new Error("Invalid title");
        }
        if (typeof obj.description !== "string" || !Array.isArray(obj.dateRange)) {
            throw new Error("Invalid maintenance");
        }
        if (!STRATEGIES.has(obj.strategy)) {
            throw new Error("Invalid strategy");
        }
        if (![true, false, 0, 1].includes(obj.active)) {
            throw new Error("Invalid active state");
        }
        if (obj.timezoneOption && obj.timezoneOption !== "SAME_AS_SERVER") {
            try {
                Intl.DateTimeFormat(undefined, { timeZone: obj.timezoneOption });
            } catch {
                throw new Error("Invalid timezone");
            }
        }

        const parseDate = (value, name, required = false) => {
            if (value === null || value === undefined || value === "") {
                if (required) {
                    throw new Error(`Invalid ${name} date`);
                }
                return null;
            }
            if (typeof value !== "string") {
                throw new Error(`Invalid ${name} date`);
            }
            const date = new Date(value);
            if (isNaN(date.getTime()) || date.getFullYear() > 9999) {
                throw new Error(`Invalid ${name} date`);
            }
            return date;
        };
        const startDate = parseDate(obj.dateRange[0], "start", obj.strategy === "single");
        const endDate = parseDate(obj.dateRange[1], "end", obj.strategy === "single");
        if (startDate && endDate && endDate <= startDate) {
            throw new Error("End date must be after start date");
        }

        const validateTime = (time) =>
            time &&
            Number.isInteger(time.hours) &&
            Number.isInteger(time.minutes) &&
            time.hours >= 0 &&
            time.hours < 24 &&
            time.minutes >= 0 &&
            time.minutes < 60;
        if (
            obj.strategy.startsWith("recurring-") &&
            (!Array.isArray(obj.timeRange) || !validateTime(obj.timeRange[0]) || !validateTime(obj.timeRange[1]))
        ) {
            throw new Error("Invalid maintenance time");
        }
        if (
            obj.strategy === "recurring-interval" &&
            (!Number.isInteger(Number(obj.intervalDay)) ||
                Number(obj.intervalDay) < 1 ||
                Number(obj.intervalDay) > 3650)
        ) {
            throw new Error("Invalid interval");
        }
        if (
            obj.strategy === "recurring-weekday" &&
            (!Array.isArray(obj.weekdays) ||
                obj.weekdays.length === 0 ||
                obj.weekdays.some((day) => !Number.isInteger(day) || day < 0 || day > 6))
        ) {
            throw new Error("Invalid weekdays");
        }
        if (
            obj.strategy === "recurring-day-of-month" &&
            (!Array.isArray(obj.daysOfMonth) ||
                obj.daysOfMonth.length === 0 ||
                obj.daysOfMonth.some(
                    (day) => !((Number.isInteger(day) && day >= 1 && day <= 31) || day === "lastDay1")
                ))
        ) {
            throw new Error("Invalid days of month");
        }
        if (obj.strategy === "cron") {
            if (
                !Number.isInteger(Number(obj.durationMinutes)) ||
                Number(obj.durationMinutes) < 1 ||
                Number(obj.durationMinutes) > 24 * 60
            ) {
                throw new Error("Invalid duration");
            }
            if (typeof obj.cron !== "string") {
                throw new Error("Invalid cron");
            }
        }
        model.title = obj.title;
        model.description = obj.description;
        model.strategy = obj.strategy;
        model.interval_day = obj.intervalDay;
        model.timezone = obj.timezoneOption;
        model.active = obj.active;

        if (startDate) {
            model.start_date = obj.dateRange[0];
        } else {
            model.start_date = null;
        }

        if (endDate) {
            model.end_date = obj.dateRange[1];
        } else {
            model.end_date = null;
        }

        if (model.strategy === "cron") {
            model.duration = obj.durationMinutes * 60;
            model.cron = obj.cron;
            this.validateCron(model.cron);
        }

        if (model.strategy.startsWith("recurring-")) {
            model.start_time = parseTimeFromTimeObject(obj.timeRange[0]);
            model.end_time = parseTimeFromTimeObject(obj.timeRange[1]);
            model.weekdays = JSON.stringify(obj.weekdays);
            model.days_of_month = JSON.stringify(obj.daysOfMonth);
            await model.generateCron();
            if (model.duration <= 0 || model.duration > 24 * 60 * 60) {
                throw new Error("Invalid duration");
            }
            this.validateCron(model.cron);
        }
        return model;
    }

    /**
     * Throw error if cron is invalid
     * @param {string|Date} cron Pattern or date
     * @returns {void}
     */
    static validateCron(cron) {
        let job = new Cron(cron, { sloppyRanges: true }, () => {});
        job.stop();
    }

    /**
     * Count the interval from a window that is resumed instead of opened by the job, unless its start is known.
     * @returns {boolean} True if the start was set
     */
    recordResumedWindow(startDate) {
        const start = dayjs.utc(startDate);
        const lastStart = this.last_start_date && dayjs.utc(this.last_start_date);
        if (this.strategy !== "recurring-interval" || (lastStart && !lastStart.isBefore(start))) {
            return false;
        }
        this.last_start_date = start.format(SQL_DATETIME_FORMAT);
        return true;
    }

    /**
     * Keep the jobs of a draft from doing anything until it is stored. It may still be refused, and a new one has no ID.
     * @returns {void}
     */
    hold() {
        this.modelMeta.isHeld = true;
    }

    /**
     * Let the jobs work, and log what the start did. If a job was due meanwhile, the maintenance has to be started again
     * to make up for it.
     * @returns {boolean} True if a job was due
     */
    release() {
        const { hasMissedTick, hasNewPattern, status } = this.modelMeta;
        this.modelMeta.isHeld = false;
        if (hasNewPattern) {
            this.logNewPattern();
        }
        // The second start logs the window itself, if it is still open.
        if (status === "under-maintenance" && !hasMissedTick) {
            this.logOpening();
        }
        return Boolean(hasMissedTick);
    }

    logNewPattern() {
        log.info("maintenance", "Generate cron for maintenance id: " + this.id);
    }

    logOpening() {
        log.info("maintenance", "Maintenance id: " + this.id + " is under maintenance now");
    }

    /**
     * Wrap the work of a job or timer, so that it waits for the release
     * @returns {Function} Callback for the job
     */
    unlessHeld(work) {
        return async () => {
            if (this.modelMeta.isHeld) {
                this.modelMeta.hasMissedTick = true;
                return;
            }
            return work();
        };
    }

    /**
     * Run the cron
     * @param {boolean} throwError Should an error be thrown on failure
     * @param {boolean} recovery Restore an already-running timeslot without persistence or publication
     * @returns {Promise<boolean>} True if a recovery changed the model, which the caller has to save
     */
    async run(runtime, server, throwError = false, recovery = false) {
        this.stop();
        if (!this.active) {
            return false;
        }
        const generation = this.modelMeta.generation;
        let timezone = await this.getTimezone(server);
        this.modelMeta.timezone = timezone;

        const scheduleError = this.getScheduleError();
        if (scheduleError) {
            this.modelMeta.startError = scheduleError;
            log.error("maintenance", `Maintenance id: ${this.id ?? "new"} does not run: ${scheduleError}`);
            if (throwError) {
                throw new Error(scheduleError);
            }
            return false;
        }

        if (this.end_date && dayjs().isAfter(dayjs.tz(this.end_date, timezone))) {
            return false;
        }

        log.debug("maintenance", "Run maintenance id: " + (this.id ?? "new"));

        // 1.21.2 migration
        if (!this.cron) {
            await this.generateCron();
            if (!this.timezone) {
                this.timezone = "UTC";
                timezone = this.timezone;
                this.modelMeta.timezone = timezone;
            }
        }

        if (this.strategy === "manual") {
            // Do nothing, because it is controlled by the user
        } else if (this.strategy === "single") {
            const now = dayjs();
            const start = dayjs.tz(this.start_date, timezone);
            const end = dayjs.tz(this.end_date, timezone);
            const notify = async () => {
                if (!this.active || this.modelMeta.generation !== generation) {
                    return;
                }
                await server.sendMaintenanceListByUserID(this.user_id);
            };

            if (now.isBefore(start)) {
                const begin = this.unlessHeld(async () => {
                    if (!this.active || this.modelMeta.generation !== generation) {
                        return;
                    }
                    delete this.modelMeta.job;
                    this.logOpening();
                    await notify();
                });
                this.modelMeta.job = new Cron(start.toISOString(), { timezone: "UTC" }, begin);
            }
            const finish = this.unlessHeld(async () => {
                if (!this.active || this.modelMeta.generation !== generation) {
                    return;
                }
                delete this.modelMeta.endJob;
                log.info("maintenance", "Maintenance id: " + this.id + " has ended");
                await notify();
            });
            this.modelMeta.endJob = new Cron(end.toISOString(), { timezone: "UTC" }, finish);
        } else if (this.cron != null) {
            // Here should be cron or recurring
            try {
                this.modelMeta.status = "scheduled";

                // Returns true if a recovery changed the model.
                let startEvent = async (customDuration = 0, notify = true, persist = true, resumedStart = null) => {
                    const timezone = await this.getTimezone(server);
                    if (
                        !this.active ||
                        this.modelMeta.generation !== generation ||
                        (this.start_date && dayjs().isBefore(dayjs.tz(this.start_date, timezone))) ||
                        (this.end_date && dayjs().isAfter(dayjs.tz(this.end_date, timezone)))
                    ) {
                        return;
                    }

                    if (!this.modelMeta.isHeld) {
                        this.logOpening();
                    }

                    let duration = await this.inferDuration(server, customDuration);
                    if (!this.active || this.modelMeta.generation !== generation) {
                        return;
                    }

                    // Nothing may wait or fail between the status and the timer that ends it.
                    this.modelMeta.status = "under-maintenance";
                    clearTimeout(this.modelMeta.durationTimeout);

                    if (persist) {
                        this.last_start_date = dayjs().utc().format(SQL_DATETIME_FORMAT);
                    }
                    if (notify) {
                        server.sendMaintenanceListByUserID(this.user_id);
                    }

                    const close = this.unlessHeld(() => {
                        if (!this.active || this.modelMeta.generation !== generation) {
                            return;
                        }
                        // End of maintenance for this timeslot
                        this.modelMeta.status = "scheduled";
                        delete this.modelMeta.durationTimeout;
                        server.sendMaintenanceListByUserID(this.user_id);
                    });
                    this.modelMeta.durationTimeout = setTimeout(() => void close(), duration);

                    if (persist) {
                        // Only this column: an edit may store the others while this write waits.
                        const { id, last_start_date } = this;
                        await runtime.runPromise(
                            MaintenanceRepository.use((maintenances) => maintenances.saveStart(id, { last_start_date }))
                        );
                        return;
                    }
                    return this.recordResumedWindow(resumedStart);
                };

                // Create Cron
                if (this.strategy === "recurring-interval") {
                    const { start } = await this.getDateRange(server);
                    // Croner only looks for runs after startAt, so a window that opens with the range needs an earlier one.
                    const startAt = start?.subtract(1, "millisecond").toISOString();

                    this.modelMeta.job = new Cron(
                        this.cron,
                        {
                            timezone,
                            startAt,
                        },
                        this.unlessHeld(async () => {
                            if (!(await this.isWindowDue(server, dayjs()))) {
                                log.debug(
                                    "maintenance",
                                    "Maintenance id: " + this.id + " has a day off, skipping start event"
                                );
                                return;
                            }
                            return startEvent();
                        })
                    );
                } else {
                    this.modelMeta.job = new Cron(
                        this.cron,
                        {
                            timezone,
                            // Stored patterns such as "5/15 * * * *" were valid before Croner 10.
                            sloppyRanges: true,
                        },
                        this.unlessHeld(() => startEvent())
                    );
                }

                // Continue if the maintenance is still in the window
                let runningTimeslot = await this.getRunningTimeslot(server);

                if (runningTimeslot) {
                    const duration = dayjs(runningTimeslot.endDate).diff(dayjs());
                    // It ended during the checks. Without a duration it would start for its full length.
                    if (duration <= 0) {
                        return false;
                    }
                    log.debug("maintenance", `Maintenance id: ${this.id ?? "new"} Remaining duration: ${duration}ms`);
                    return Boolean(await startEvent(duration, !recovery, !recovery, runningTimeslot.startDate));
                }
            } catch (e) {
                this.stop();
                this.modelMeta.startError = e.message;
                log.error("maintenance", "Error in maintenance id: " + (this.id ?? "new"));
                log.error("maintenance", "Cron: " + this.cron);
                log.error("maintenance", e);

                if (throwError) {
                    throw e;
                }
            }
        } else {
            log.error("maintenance", `Maintenance id: ${this.id ?? "new"} has no cron`);
        }
        return false;
    }

    /**
     * Get timeslots where maintenance is running
     * @returns {object|null} Maintenance time slot
     */
    async getRunningTimeslot(server) {
        const current = dayjs();
        let start;
        let end;

        if (this.strategy.startsWith("recurring-")) {
            const previousRun = this.modelMeta.job.nextRun(current.subtract(25, "hour").toDate());
            if (!previousRun) {
                return null;
            }
            start = dayjs(previousRun);
            let timeslot = await this.getTimeslot(server, start.toDate());
            end = dayjs(timeslot.endDate);
            if (!end.isAfter(current)) {
                const nextRun = this.modelMeta.job.nextRun(start.add(1, "millisecond").toDate());
                if (!nextRun) {
                    return null;
                }
                start = dayjs(nextRun);
                timeslot = await this.getTimeslot(server, start.toDate());
                end = dayjs(timeslot.endDate);
            }
        } else {
            // Windows can overlap. All are equally long, so the one that started last also ends last.
            const [lastRun] = this.modelMeta.job.previousRuns(1, current.add(1, "millisecond").toDate());
            if (!lastRun) {
                return null;
            }
            start = dayjs(lastRun);
            end = start.add(this.duration, "second");
        }

        if (current.isBefore(start) || !current.isBefore(end) || !(await this.isWindowDue(server, start))) {
            return null;
        }
        const range = await this.getDateRange(server);
        if (range.start?.isAfter(current) || range.end?.isBefore(current)) {
            return null;
        }
        return { startDate: start.toISOString(), endDate: end.toISOString() };
    }

    /**
     * Calculate the maintenance duration
     * @param {number} customDuration - The custom duration in milliseconds.
     * @returns {number} The inferred duration in milliseconds.
     */
    async inferDuration(server, customDuration) {
        // Check if duration is still in the window. If not, use the duration from the current time to the end of the window
        const now = dayjs();
        let duration;
        if (customDuration > 0) {
            duration = customDuration;
        } else if (this.strategy.startsWith("recurring-")) {
            const timeslot = await this.getTimeslot(server, now.toDate());
            duration = dayjs(timeslot.endDate).diff(now);
        } else {
            duration = this.duration * 1000;
        }
        if (this.end_date) {
            duration = Math.min(duration, dayjs.tz(this.end_date, await this.getTimezone(server)).diff(now));
        }
        return Math.max(0, duration);
    }

    /**
     * Stop the maintenance
     * @returns {void}
     */
    stop() {
        this.modelMeta.generation = (this.modelMeta.generation || 0) + 1;
        if (this.modelMeta.job) {
            this.modelMeta.job.stop();
            delete this.modelMeta.job;
        }
        if (this.modelMeta.endJob) {
            this.modelMeta.endJob.stop();
            delete this.modelMeta.endJob;
        }
        if (this.modelMeta.durationTimeout) {
            clearTimeout(this.modelMeta.durationTimeout);
            delete this.modelMeta.durationTimeout;
        }
        delete this.modelMeta.status;
        delete this.modelMeta.startError;
        delete this.modelMeta.hasMissedTick;
    }

    /**
     * Is this maintenance currently active
     * @returns {Promise<boolean>} The maintenance is active?
     */
    async isUnderMaintenance(server) {
        return (await this.getStatus(server)) === "under-maintenance";
    }

    /**
     * Get the timezone of the maintenance
     * @returns {Promise<string>} timezone
     */
    async getTimezone(server) {
        if (!this.timezone || this.timezone === "SAME_AS_SERVER") {
            return await server.getTimezone();
        }
        try {
            Intl.DateTimeFormat(undefined, { timeZone: this.timezone });
            return this.timezone;
        } catch {
            log.warn("maintenance", `Invalid legacy timezone ${this.timezone}; using server timezone`);
            return await server.getTimezone();
        }
    }

    /**
     * Get offset for timezone
     * @returns {Promise<string>} offset
     */
    async getTimezoneOffset(server) {
        return dayjs.tz(dayjs(), await this.getTimezone(server)).format("Z");
    }

    /**
     * Get the current status of the maintenance
     * @returns {Promise<string>} Current status
     */
    async getStatus(server) {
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

        // Check if the maintenance is started
        if (this.start_date && dayjs().isBefore(dayjs.tz(this.start_date, await this.getTimezone(server)))) {
            return "scheduled";
        }

        // Check if the maintenance is ended
        if (this.end_date && dayjs().isAfter(dayjs.tz(this.end_date, await this.getTimezone(server)))) {
            return "ended";
        }

        if (this.strategy === "single") {
            return "under-maintenance";
        }

        if (!this.modelMeta.status) {
            return "unknown";
        }

        return this.modelMeta.status;
    }

    /**
     * Generate Cron for recurring maintenance
     * @returns {Promise<void>}
     */
    async generateCron() {
        if (this.modelMeta.isHeld) {
            this.modelMeta.hasNewPattern = true;
        } else {
            this.logNewPattern();
        }

        if (this.strategy === "cron") {
            // Do nothing for cron
        } else if (!this.strategy.startsWith("recurring-")) {
            this.cron = "";
        } else if (this.strategy === "recurring-interval") {
            // For intervals, the pattern is used to check if the execution should be started
            let array = this.start_time.split(":");
            let hour = parseInt(array[0]);
            let minute = parseInt(array[1]);
            this.cron = `${minute} ${hour}  * * *`;
            this.duration = this.calcDuration();
            log.debug("maintenance", "Cron: " + this.cron);
            log.debug("maintenance", "Duration: " + this.duration);
        } else if (this.strategy === "recurring-weekday") {
            let list = this.getDayOfWeekList();
            let array = this.start_time.split(":");
            let hour = parseInt(array[0]);
            let minute = parseInt(array[1]);
            this.cron = minute + " " + hour + " * * " + list.join(",");
            this.duration = this.calcDuration();
        } else if (this.strategy === "recurring-day-of-month") {
            let list = this.getDayOfMonthList();
            let array = this.start_time.split(":");
            let hour = parseInt(array[0]);
            let minute = parseInt(array[1]);

            let dayList = [];

            for (let day of list) {
                if (typeof day === "string" && day.startsWith("lastDay")) {
                    if (day === "lastDay1") {
                        dayList.push("L");
                    }
                    // Unfortunately, lastDay2-4 is not supported by cron
                } else {
                    dayList.push(day);
                }
            }

            // Remove duplicate
            dayList = [...new Set(dayList)];

            this.cron = minute + " " + hour + " " + dayList.join(",") + " * *";
            this.duration = this.calcDuration();
        }
    }
}

export default Maintenance;
