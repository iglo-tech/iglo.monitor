import { expect, onTestFinished, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ContractServer, number, record } from "@/../test/integration-test/contracts/harness";
import type { Fields } from "@/../test/integration-test/contracts/harness";
import { monitorPayload } from "@/../test/integration-test/contracts/payloads";

setDefaultTimeout(60_000);

// The writes of a real server are too fast for a client to get in between, so this one holds back a pause.
test("a monitor that is being paused does not start when its group resumes", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-held-pause-"));
    onTestFinished(() => fs.rmSync(directory, { recursive: true, force: true }));
    const hold = path.join(directory, "hold");
    const { server, client } = await ContractServer.startWithAdmin({
        env: {
            BUN_OPTIONS: `--preload=${path.join(import.meta.dirname, "preload-held-pause.ts")}`,
            TEST_HOLD: hold,
        },
    });
    await server.during(async () => {
        const ok = { ok: true };
        const add = async (values: Fields) =>
            number(record(await client.request("add", monitorPayload(values))).monitorID);
        const group = await add({ type: "group", name: "Group" });
        const mark = client.mark();
        const child = await add({ url: "http://target.test/", parent: group, interval: 3600 });
        // Its first check still sends a request after the reply, and may do so late.
        await client.next(mark, "heartbeat", ([beat]) => record(beat).monitorID === child);
        expect(await client.request("pauseMonitor", group)).toMatchObject(ok);

        fs.writeFileSync(hold, "");
        const paused = client.request("pauseMonitor", child);
        expect(await client.request("resumeMonitor", group)).toMatchObject(ok);
        const before = server.outbound.requests.length;
        fs.rmSync(hold);
        expect(await paused).toMatchObject(ok);
        // Longer than the delay of a first check after a resume.
        await Bun.sleep(1500);
        expect(server.outbound.requests).toHaveLength(before);
    });
});
