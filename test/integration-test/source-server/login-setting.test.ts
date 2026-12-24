import { expect, onTestFinished, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ContractServer, credentials, until } from "@/../test/integration-test/contracts/harness";

setDefaultTimeout(60_000);

// A compiled binary cannot load the preload.
test("the login setting is saved in one step with its effects on other sessions", async () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-login-setting-"));
    onTestFinished(() => fs.rmSync(directory, { recursive: true, force: true }));
    const hold = path.join(directory, "hold");
    const { server, client } = await ContractServer.startWithAdmin({
        env: {
            BUN_OPTIONS: `--preload=${path.join(import.meta.dirname, "preload-user-lookup.ts")}`,
            TEST_HOLD: hold,
        },
    });
    await server.during(async () => {
        const saved = { ok: true, msg: "Saved." };
        expect(await client.request("setSettings", { disableAuth: true }, credentials.password)).toMatchObject(saved);
        const automatic = await server.connect();
        expect(automatic.since(0, "autoLogin", "loginRequired")).toEqual([{ event: "autoLogin", args: [] }]);

        fs.writeFileSync(hold, "");
        const connecting = server.connect();
        await until(() => fs.existsSync(`${hold}.reached`), "the lookup did not start");
        expect(await client.request("setSettings", { disableAuth: false }, "")).toMatchObject(saved);
        fs.rmSync(hold);

        const late = await connecting;
        expect(late.since(0, "autoLogin", "loginRequired")).toEqual([{ event: "loginRequired", args: [] }]);
        expect(await late.request("getSettings")).toMatchObject({ ok: false, msg: "You are not logged in." });
        await until(() => automatic.closed, "the client that was logged in is still connected");
        expect(await client.request("getSettings")).toMatchObject({ ok: true, data: { disableAuth: false } });
    });
});
