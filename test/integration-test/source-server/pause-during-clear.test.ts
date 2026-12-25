import { expect, onTestFinished, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ContractServer, number, record, until } from "@/../test/integration-test/contracts/harness";
import { monitorPayload } from "@/../test/integration-test/contracts/payloads";

setDefaultTimeout(60_000);

// A clearing is too fast for a client to get in between, so this server holds it back.
test.each([["clearHeartbeats"], ["clearStatistics"]])(
    "a monitor that is paused during %s stays paused",
    async (event) => {
        const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-held-clear-"));
        onTestFinished(() => fs.rmSync(directory, { recursive: true, force: true }));
        const hold = path.join(directory, "hold");
        const { server, client } = await ContractServer.startWithAdmin({
            env: {
                BUN_OPTIONS: `--preload=${path.join(import.meta.dirname, "preload-held-clear.ts")}`,
                TEST_HOLD: hold,
            },
        });
        await server.during(async () => {
            const values = monitorPayload({ url: "http://target.test/", interval: 3600 });
            const mark = client.mark();
            const id = number(record(await client.request("add", values)).monitorID);
            await client.next(mark, "heartbeat", ([beat]) => record(beat).monitorID === id);

            fs.writeFileSync(hold, "");
            const cleared = client.request(event, ...(event === "clearHeartbeats" ? [id] : []));
            await until(() => server.output().includes("The clearing starts"), "The clearing did not start");
            let isPaused = false;
            const paused = client.request("pauseMonitor", id).then((reply) => {
                isPaused = true;
                return reply;
            });
            await Bun.sleep(300);
            expect(isPaused).toBe(false);
            fs.rmSync(hold);
            expect(await cleared).toEqual({ ok: true });
            expect(await paused).toMatchObject({ ok: true });

            const before = server.outbound.requests.length;
            await Bun.sleep(1500);
            expect(server.outbound.requests).toHaveLength(before);
            expect(server.row("SELECT active FROM monitor WHERE id = ?", id)).toEqual({ active: 0 });
        });
    }
);
