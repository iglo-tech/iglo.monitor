import fs from "node:fs";

type Register = (schedule: string, handler: () => void, options?: { tz?: string }) => Pick<Bun.CronJob, "stop">;

const register = Bun.cron as Register;
const write = (line: string) => fs.appendFileSync(process.env.TEST_JOBS ?? "", `${line}\n`);

/** Writes a line for each background job that the server starts or stops: its schedule and its timezone. */
const cron: Register = (schedule, handler, options) => {
    const job = register(schedule, handler, options);
    const name = `${schedule} ${options?.tz}`;
    write(`start ${name}`);
    return {
        stop: () => {
            write(`stop ${name}`);
            return job.stop();
        },
    };
};
Object.assign(Bun, { cron });
