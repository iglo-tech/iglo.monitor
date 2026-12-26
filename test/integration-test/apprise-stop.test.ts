import { expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import { ContractServer } from "@/../test/integration-test/contracts/harness";

const isRunning = (pid: string) => {
    try {
        // A process that has ended (Z) or is being removed at this moment (X) is gone as well.
        return !/\) [ZX] /.test(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
    } catch {
        return false;
    }
};

test("a stop of the server ends a delivery through Apprise that does not finish", async () => {
    const { server, client } = await ContractServer.startWithAdmin({
        programs: { apprise: 'sleep 60 & echo "$$ $!" > "$HOME/pids"; wait' },
        // Or Bun ends the programs itself, with the `bunfig.toml` of the checkout.
        env: { BUN_FEATURE_FLAG_NO_ORPHANS: "0" },
    });
    try {
        const pids = path.join(server.dataDir, "pids");
        // The reply never comes: the server stops first.
        client
            .request("testNotification", { name: "Hanging", type: "apprise", appriseURL: "json://target.test" })
            .catch(() => {});
        while (!fs.existsSync(pids) || fs.readFileSync(pids, "utf8") === "") {
            await Bun.sleep(20);
        }
        const started = fs.readFileSync(pids, "utf8").trim().split(" ");

        // Waits for the server to end.
        await server.restart(async () => {
            // A killed process is gone a moment later. The `sleep` would run for much longer.
            const deadline = Date.now() + 10_000;
            while (started.some(isRunning) && Date.now() < deadline) {
                await Bun.sleep(50);
            }
            expect(started.filter(isRunning)).toEqual([]);
        });
    } finally {
        await server.dispose();
    }
}, 60_000);
