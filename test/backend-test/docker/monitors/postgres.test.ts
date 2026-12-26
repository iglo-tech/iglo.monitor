import { describe, test, expect, setDefaultTimeout } from "bun:test";
import { asClass } from "@/../test/prepared-checks";
import { PostgreSqlContainer } from "@testcontainers/postgresql";
import { postgresCheck } from "@/server/monitor-types/postgres";
import { UP, PENDING } from "@/constants";

setDefaultTimeout(60_000);

describe.skipIf(!!process.env.CI && (process.platform !== "linux" || process.arch !== "x64"))(
    "Postgres Single Node",
    () => {
        test("check() sets status to UP when Postgres server is reachable", async () => {
            const postgresContainer = await new PostgreSqlContainer("postgres:latest")
                .withStartupTimeout(60_000)
                .start();
            const postgresMonitor = asClass(postgresCheck);
            const monitor = {
                databaseConnectionString: postgresContainer.getConnectionUri(),
            };

            const heartbeat = {
                msg: "",
                status: PENDING,
            };

            try {
                await postgresMonitor.check(monitor, heartbeat, {});
                expect(heartbeat.status).toBe(UP);
            } finally {
                await postgresContainer.stop();
            }
        }, 120_000);

        test("check() rejects when Postgres server is not reachable", async () => {
            const postgresMonitor = asClass(postgresCheck);
            const monitor = {
                databaseConnectionString: "http://localhost:15432",
            };

            const heartbeat = {
                msg: "",
                status: PENDING,
            };

            // regex match any string
            const regex = /.+/;

            await expect(postgresMonitor.check(monitor, heartbeat, {})).rejects.toThrow(regex);
        });
    }
);
