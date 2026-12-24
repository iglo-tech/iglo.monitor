import { expect, setDefaultTimeout, test } from "bun:test";
import { ContractServer, record } from "@/../test/integration-test/contracts/harness";
import { manualMaintenance } from "@/../test/integration-test/contracts/payloads";

setDefaultTimeout(60_000);

// Only a development server can restore a snapshot.
test("a maintenance that a restored snapshot does not have is gone, and its job is silent", async () => {
    const { server, client } = await ContractServer.startWithAdmin({ env: { NODE_ENV: "development" } });
    try {
        const snapshot = async (action: string) => (await fetch(`${server.url}/_e2e/${action}-sqlite-snapshot`)).status;
        expect(await snapshot("take")).toBe(200);
        const everySecond = { ...manualMaintenance, strategy: "cron", cron: "* * * * * *", durationMinutes: 1 };
        const added = record(await client.request("addMaintenance", everySecond, { monitors: [] }));
        expect(added).toMatchObject({ ok: true });
        // Its job sends the list each time.
        const mark = client.mark();
        await client.next(mark, "maintenanceList");
        await client.next(client.mark(), "maintenanceList");

        expect(await snapshot("restore")).toBe(200);
        const restored = client.mark();
        expect(await client.request("getMaintenance", added.maintenanceID)).toMatchObject({ ok: false });
        await Bun.sleep(2500);
        expect(client.since(restored, "maintenanceList")).toEqual([]);
    } finally {
        await server.dispose();
    }
});
