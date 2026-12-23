import { expect, setDefaultTimeout, test } from "bun:test";
import path from "node:path";
import { ContractServer, record } from "@/../test/integration-test/contracts/harness";
import { manualMaintenance } from "@/../test/integration-test/contracts/payloads";

setDefaultTimeout(60_000);

/** The offset of Tokyo that a server reports when its own clock shows `time`. */
async function tokyoOffset(host: string, time: string) {
    const { server, client } = await ContractServer.startWithAdmin({
        env: {
            BUN_OPTIONS: `--preload=${path.join(import.meta.dirname, "preload-clock.ts")}`,
            TEST_CLOCK: time,
            TZ: host,
        },
    });
    try {
        const values = { ...manualMaintenance, timezoneOption: "Asia/Tokyo" };
        const { maintenanceID } = record(await client.request("addMaintenance", values, { monitors: [] }));
        const { maintenance } = record(await client.request("getMaintenance", maintenanceID));
        return record(maintenance).timezoneOffset;
    } finally {
        await server.dispose();
    }
}

// Warsaw changes its clock at 01:00 UTC on both days. A compiled binary cannot load the preload.
test.concurrent.each([
    ["UTC", "2027-03-27T20:00:00Z", "+09:00"],
    ["UTC", "2026-10-24T20:00:00Z", "+09:00"],
    ["Europe/Warsaw", "2027-03-27T12:00:00Z", "+09:00"],
    // Bug #252: the fix makes these two "+09:00" as well.
    ["Europe/Warsaw", "2027-03-27T20:00:00Z", "+08:00"],
    ["Europe/Warsaw", "2026-10-24T20:00:00Z", "+10:00"],
])("a server in %s at %s reports %s for Tokyo", async (host, time, offset) => {
    expect(await tokyoOffset(host, time)).toBe(offset);
});
