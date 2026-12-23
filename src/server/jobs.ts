import type { AppRuntime } from "@/server/app-runtime";
import { DataRetention } from "@/server/jobs/clear-old-data";
import { incrementalVacuum } from "@/server/jobs/incremental-vacuum";
import type { SQLiteStoreContract } from "@/server/db-migrations";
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

type BackgroundJob = {
    name: string;
    interval: string;
    jobFunc: (store: SQLiteStoreContract, runtime: AppRuntime) => unknown;
    exclusive?: boolean;
};

const jobDefinitions: BackgroundJob[] = [
    {
        name: "clear-old-data",
        interval: "14 03 * * *",
        jobFunc: (_store, runtime) => runtime.runPromise(DataRetention.use((retention) => retention.clearOldData)),
        exclusive: true,
    },
    {
        name: "incremental-vacuum",
        interval: "*/5 * * * *",
        jobFunc: incrementalVacuum,
        exclusive: false,
    },
];

function scheduleBackgroundJobs(
    store: SQLiteStoreContract,
    coordinator: DatabaseMaintenanceCoordinator,
    timezone: string | undefined,
    runtime: AppRuntime,
    CronClass: CronConstructor = BunCron,
    scheduledJobs: CronJobLike[] = []
) {
    for (const job of jobDefinitions) {
        scheduledJobs.push(
            new CronClass(job.interval, { name: job.name, timezone }, () =>
                coordinator[job.exclusive ? "maintain" : "run"](() => job.jobFunc(store, runtime))
            )
        );
    }
    return scheduledJobs;
}

async function initBackgroundJobs(
    store: SQLiteStoreContract,
    coordinator: DatabaseMaintenanceCoordinator,
    timezone: string | undefined,
    runtime: AppRuntime,
    scheduledJobs: CronJobLike[] = []
) {
    return scheduleBackgroundJobs(store, coordinator, timezone, runtime, BunCron, scheduledJobs);
}

function stopBackgroundJobs(scheduledJobs: CronJobLike[]) {
    for (const job of scheduledJobs.splice(0)) {
        job.stop();
    }
}

export { initBackgroundJobs, scheduleBackgroundJobs, stopBackgroundJobs };
