import { expect, setDefaultTimeout, test } from "bun:test";
import { ContractServer, credentials } from "@/../test/integration-test/contracts/harness";

setDefaultTimeout(60_000);

// Only a development server can restore a snapshot.
test("the uptime comes from the restored database, not from the memory of the server", async () => {
    const { server } = await ContractServer.startWithAdmin({ env: { NODE_ENV: "development" } });
    await server.during(async () => {
        const snapshot = async (action: string) => (await fetch(`${server.url}/_e2e/${action}-sqlite-snapshot`)).status;
        // The monitor is paused, so that no check stores a beat.
        server.execute(
            "INSERT INTO monitor (id, name, active, interval, type, user_id) VALUES (1, 'paused', 0, 60, 'manual', 1)"
        );
        const today = Math.floor(Date.now() / 86_400_000) * 86_400;
        server.execute("INSERT INTO stat_daily (monitor_id, timestamp, ping, up, down) VALUES (1, ?, 10, 1, 1)", today);
        expect(await snapshot("take")).toBe(200);
        server.execute("UPDATE stat_daily SET down = 0");

        const uptimeAtLogin = async () => {
            const client = await server.connect();
            await client.login(credentials.username);
            const [, , uptime] = await client.next(0, "uptime", ([, period]) => period === "1y");
            client.close();
            return uptime;
        };
        expect(await uptimeAtLogin()).toBe(1);
        expect(await snapshot("restore")).toBe(200);
        expect(await uptimeAtLogin()).toBe(0.5);
    });
});
