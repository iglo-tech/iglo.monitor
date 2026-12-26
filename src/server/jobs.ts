import type { ManagedRuntime } from "effect/ManagedRuntime";
import { DataRetention } from "@/server/jobs/clear-old-data";
import { incrementalVacuum } from "@/server/jobs/incremental-vacuum";
import { log } from "@/server/logger";
import { readableError } from "@/server/readable-error";
import { cronTimezone } from "@/util/cron-timezone";
import type { Sqlite } from "@/server/services/sqlite";
import type { DatabaseMaintenanceCoordinator } from "@/server/database-maintenance";

type JobCallback = () => unknown;

type CronJobLike = {
    stop: () => void;
};

type CronConstructor = new (
    interval: string,
    options: { name: string; timezone?: string },
    callback: JobCallback
) => CronJobLike;

function scheduleInProcessCron(interval: string, callback: JobCallback, timezone?: string): Bun.CronJob {
    if (!timezone) {
        return Bun.cron(interval, callback);
    }

    // @types/bun 1.3.x does not yet declare the 1.4 `{ tz }` overload.
    return (Bun.cron as (schedule: string, handler: JobCallback, options: { tz: string }) => Bun.CronJob)(
        interval,
        callback,
        { tz: timezone }
    );
}

class BunCron implements CronJobLike {
    #job: Bun.CronJob;

    constructor(interval: string, options: { name: string; timezone?: string }, callback: JobCallback) {
        this.#job = scheduleInProcessCron(interval, callback, options.timezone);
    }

    stop() {
        this.#job.stop();
    }
}

type JobRuntime = Pick<ManagedRuntime<DataRetention | Sqlite, unknown>, "runPromise">;

type BackgroundJob = {
    name: string;
    interval: string;
    jobFunc: (runtime: JobRuntime) => unknown;
    exclusive?: boolean;
};

const jobDefinitions: BackgroundJob[] = [
    {
        name: "clear-old-data",
        interval: "14 03 * * *",
        jobFunc: (runtime) => runtime.runPromise(DataRetention.use((retention) => retention.clearOldData)),
        exclusive: true,
    },
    {
        name: "incremental-vacuum",
        interval: "*/5 * * * *",
        jobFunc: (runtime) => runtime.runPromise(incrementalVacuum),
        exclusive: false,
    },
];

function scheduleBackgroundJobs(
    coordinator: DatabaseMaintenanceCoordinator,
    timezone: string | undefined,
    runtime: JobRuntime,
    CronClass: CronConstructor = BunCron,
    scheduledJobs: CronJobLike[] = []
) {
    try {
        for (const job of jobDefinitions) {
            scheduledJobs.push(
                new CronClass(job.interval, { name: job.name, timezone }, () =>
                    coordinator[job.exclusive ? "maintain" : "run"](() => job.jobFunc(runtime))
                )
            );
        }
    } catch (error) {
        // The caller does not get these jobs, so nothing else could stop them.
        stopBackgroundJobs(scheduledJobs);
        throw error;
    }
    return scheduledJobs;
}

function stopBackgroundJobs(scheduledJobs: CronJobLike[]) {
    for (const job of scheduledJobs.splice(0)) {
        job.stop();
    }
}

/** The jobs of a server, which run in its timezone. */
class BackgroundJobs {
    readonly #getTimezone: () => Promise<string>;
    readonly #schedule: (timezone: string) => CronJobLike[];
    #jobs: CronJobLike[] = [];
    #running = false;
    #timezone: string | null = null;
    #lastUpdate: Promise<void> = Promise.resolve();

    constructor(getTimezone: () => Promise<string>, schedule: (timezone: string) => CronJobLike[]) {
        this.#getTimezone = getTimezone;
        this.#schedule = schedule;
    }

    start() {
        this.#running = true;
        return this.#update();
    }

    /** Call this after every change of the server timezone. If that cannot be read, the jobs keep the old one. */
    async changeTimezone() {
        try {
            await this.#update();
        } catch (error) {
            log.error("jobs", `Could not change the timezone of the jobs: ${readableError(error).message}`);
        }
    }

    /** A job that runs at this moment finishes. */
    stop() {
        this.#running = false;
        this.#timezone = null;
        stopBackgroundJobs(this.#jobs);
    }

    /** In UTC if the timezone cannot be used, because a cleanup at another time is better than none. */
    #scheduleIn(timezone: string) {
        const zone = cronTimezone(timezone);
        if (zone === null) {
            log.error("jobs", `The background jobs run in UTC, because they cannot use the timezone ${timezone}`);
            return this.#schedule("UTC");
        }
        try {
            return this.#schedule(zone);
        } catch (error) {
            const { message } = readableError(error);
            log.error(
                "jobs",
                `The background jobs run in UTC, because they cannot use the timezone ${zone}: ${message}`
            );
            return this.#schedule("UTC");
        }
    }

    /** One after the other, so that the last one, which reads the newest timezone, wins. */
    #update() {
        const update = this.#lastUpdate.then(async () => {
            const timezone = await this.#getTimezone();
            if (!this.#running || timezone === this.#timezone) {
                return;
            }
            const jobs = this.#scheduleIn(timezone);
            stopBackgroundJobs(this.#jobs);
            this.#jobs = jobs;
            this.#timezone = timezone;
        });
        this.#lastUpdate = update.catch(() => {});
        return update;
    }
}

export { BackgroundJobs, scheduleBackgroundJobs, stopBackgroundJobs };
