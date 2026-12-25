import { afterAll, beforeAll, expect, setDefaultTimeout, test } from "bun:test";
import path from "node:path";
import { chromium } from "playwright-core";
import type { BrowserServer } from "playwright-core";
import { ContractServer, number, record, string } from "./harness";
import { LISTENER_FAILED } from "./payloads";
import type { Client } from "./harness";
import { monitorPayload } from "./payloads";

setDefaultTimeout(60_000);

let server: ContractServer;
let client: Client;
let browser: BrowserServer;
const page = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response("<h1>Contract</h1>", { headers: { "content-type": "text/html" } }),
});

beforeAll(async () => {
    // <browsers>/chromium-<revision>/<platform>/chrome
    const browsers = path.join(path.dirname(chromium.executablePath()), "../..");
    [{ server, client }, browser] = await Promise.all([
        ContractServer.startWithAdmin({ env: { PLAYWRIGHT_BROWSERS_PATH: browsers } }),
        chromium.launchServer(),
    ]);
});

afterAll(async () => {
    await Promise.all([server?.dispose(), browser?.close(), page.stop(true)]);
});

test("testChrome returns the version, or refuses a program that is not on the list", async () => {
    expect(await client.request("testChrome", "#playwright_chromium")).toEqual({
        ok: true,
        msg: { key: "foundChromiumVersion", values: [expect.stringMatching(/^\d+(\.\d+)+$/)] },
    });
    expect(await client.request("testChrome", "/bin/sh")).toEqual({
        ok: false,
        msg: expect.stringContaining("This Chromium executable path is not allowed by default."),
    });
});

test("testChrome without an ID gets the fixed error", async () => {
    const mark = await client.settle();
    client.send("testChrome", "/bin/sh");
    // The answer to the same request with an ID comes after everything that the first one could send.
    expect(await client.request("testChrome", "/bin/sh")).toMatchObject({ ok: false });
    await client.settle();
    expect(client.errors.splice(0)).toEqual([{ type: "error", message: LISTENER_FAILED }]);
    expect(client.since(mark)).toEqual([]);
    expect(server.repeatedReplies()).toEqual([]);
});

test("testRemoteBrowser connects to the browser", async () => {
    expect(await client.request("testRemoteBrowser", { url: browser.wsEndpoint() })).toEqual({
        ok: true,
        msg: "Connected Successfully.",
    });
    expect(await client.request("testRemoteBrowser", { url: "ws://127.0.0.1:1" })).toMatchObject({ ok: false });
});

test("a browser monitor stores a screenshot that getMonitorScreenshot returns", async () => {
    const remote = record(
        await client.request("addRemoteBrowser", { name: "Remote", url: browser.wsEndpoint() }, null)
    );
    const mark = client.mark();
    const reply = record(
        await client.request(
            "add",
            monitorPayload({
                type: "real-browser",
                url: `http://127.0.0.1:${page.port}/`,
                remote_browser: remote.id,
                interval: 3600,
                timeout: 40,
            })
        )
    );
    const id = number(reply.monitorID);
    const [heartbeat] = await client.next(mark, "heartbeat");
    expect(heartbeat).toMatchObject({ monitorID: id, status: 1, msg: 200 });
    const screenshot = record(await client.request("getMonitorScreenshot", id));
    expect(screenshot).toEqual({ ok: true, image: expect.stringMatching(/^data:image\/png;base64,/) });
    const image = Buffer.from(string(screenshot.image).split(",")[1], "base64");
    expect(image.subarray(1, 4).toString()).toBe("PNG");

    const stranger = await server.connect();
    expect(await stranger.request("getMonitorScreenshot", id)).toEqual({ ok: false });
    const other = record(await client.request("add", monitorPayload({ type: "manual", active: false })));
    expect(await client.request("getMonitorScreenshot", other.monitorID)).toEqual({ ok: false });
});
