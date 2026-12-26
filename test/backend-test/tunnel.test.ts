import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import * as Redacted from "effect/Redacted";
import { defaultAppConfig } from "@/../test/app-config";
import { Realtime } from "@/server/realtime";
import { AppConfig } from "@/server/services/app-config";
import { SettingsStore } from "@/server/services/settings-store";
import { Sqlite } from "@/server/services/sqlite";
import { Tunnel } from "@/server/services/tunnel";
import { SQLiteStore } from "@/server/sqlite-store";

let directory: string;
let store: SQLiteStore;
const runtimes: Array<{ dispose(): Promise<void> }> = [];

beforeEach(async () => {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-tunnel-"));
    store = new SQLiteStore({ modelMapping: {} });
    await store.connect({
        sqlitePath: path.join(directory, "kuma.db"),
        templatePath: path.join(process.cwd(), "out/kuma.db"),
        testMode: true,
    });
});

afterEach(async () => {
    await Promise.all(runtimes.splice(0).map((runtime) => runtime.dispose()));
    await store.close();
    fs.rmSync(directory, { recursive: true, force: true });
});

/** A tunnel whose program is this shell script, and the events that its clients get. */
function makeTunnel(script: string | null, token?: string) {
    if (script !== null) {
        fs.writeFileSync(path.join(directory, "cloudflared"), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
    }
    const events: Array<[string, unknown]> = [];
    const realtime = Layer.mock(Realtime, {
        adapter: Object.assign(Object.create(null), {
            to: () => ({ emit: (event: string, value: unknown) => events.push([event, value]) }),
        }),
    });
    const config = {
        ...defaultAppConfig,
        searchPath: directory,
        cloudflaredToken: token === undefined ? undefined : Redacted.make(token),
    };
    const runtime = ManagedRuntime.make(
        Tunnel.layer.pipe(
            Layer.provideMerge(SettingsStore.layer),
            Layer.provide(Sqlite.layerFromStore(store)),
            Layer.provide(realtime),
            Layer.provide(Layer.succeed(AppConfig, config))
        )
    );
    runtimes.push(runtime);
    const run = <A, E>(use: (tunnel: Tunnel["Service"]) => Effect.Effect<A, E>) => runtime.runPromise(Tunnel.use(use));
    const waitFor = async (event: string, value: unknown) => {
        const isThere = () => events.some(([name, sent]) => name === event && Bun.deepEquals(sent, value));
        const deadline = performance.now() + 5000;
        while (!isThere() && performance.now() < deadline) {
            await Bun.sleep(5);
        }
        expect(events).toContainEqual([event, value]);
    };
    return { run, events, waitFor, dispose: () => runtime.dispose() };
}

const reportToken = 'echo "$* | $TUNNEL_TOKEN" >> "$(dirname "$0")/runs"; exec sleep 30';
/** What the script has written to `runs`, once it ends with a whole line. The shell creates the file before it writes. */
const runs = async () => {
    const file = path.join(directory, "runs");
    const read = () => (fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "");
    const deadline = performance.now() + 5000;
    while (!read().endsWith("\n") && performance.now() < deadline) {
        await Bun.sleep(5);
    }
    return read();
};

const readLines = (name: string) =>
    fs.readFileSync(path.join(directory, name), { encoding: "utf8", flag: "a+" }).trim().split("\n");
const readRuns = () => readLines("runs");

async function waitUntil(isReached: () => boolean) {
    const deadline = performance.now() + 5000;
    while (!isReached()) {
        expect(performance.now()).toBeLessThan(deadline);
        await Bun.sleep(5);
    }
}

/** The lines that the script has written to a file, once there are so many. */
async function waitForLines(name: string, count: number) {
    await waitUntil(() => readLines(name).length >= count && readLines(name)[0] !== "");
    return readLines(name);
}
const waitForRuns = (count: number) => waitForLines("runs", count);

const isAlive = (pid: number) => fs.existsSync(`/proc/${pid}`);

/** Waits for the end of a process, and then leaves the server time for a message that it must not send. */
async function waitForSilentEnd(pid: number) {
    await waitUntil(() => !isAlive(pid));
    await Bun.sleep(300);
}

test.each([
    ["a token", " token-1 ", "token-1"],
    ["the command of Cloudflare", "cloudflared.exe service install token-2", "token-2"],
    ["the end of that command", "install token-3", "token-3"],
])("%s reaches the process only through its environment", async (_name, sent, token) => {
    const { run } = makeTunnel(reportToken);
    await run((tunnel) => tunnel.start(sent));
    expect(await runs()).toBe(`tunnel --no-autoupdate run | ${token}\n`);
    expect(await run(({ storedToken }) => storedToken)).toBe(sent);
    await run(({ stop }) => stop);
});

test("the token is left out of what the process reports", async () => {
    const { run, events, waitFor } = makeTunnel('echo "bad token $TUNNEL_TOKEN" >&2');
    await run((tunnel) => tunnel.start("token-1"));
    await waitFor("cloudflared_message", "Stopped cloudflared");
    expect(events).toEqual([
        ["cloudflared_running", true],
        ["cloudflared_message", "Starting cloudflared"],
        ["cloudflared_errorMessage", "bad token [redacted]\n"],
        ["cloudflared_running", false],
        ["cloudflared_message", "Stopped cloudflared"],
    ]);
});

test("a token that the process reports in two parts is left out too", async () => {
    const { run, events, waitFor } = makeTunnel(
        'printf "bad token-" >&2; sleep 0.2; printf "1, token-2, at the end: tok" >&2'
    );
    await run((tunnel) => tunnel.start("token-1"));
    await waitFor("cloudflared_message", "Stopped cloudflared");
    const reported = events.filter(([event]) => event === "cloudflared_errorMessage").map(([, text]) => text);
    expect(reported).toEqual(["bad ", "[redacted], token-2, at the end: ", "tok"]);
});

test.each([
    ["a missing program", null, "token", "Cloudflared error: cloudflared is not found"],
    ["a missing token", "exit 0", "", "Cloudflared error: Token is not set"],
    ["a blank token", "exit 0", "   ", "Cloudflared error: Token is not set"],
    ["a token of a wrong type", "exit 0", 7, "Cloudflared error: Token is not set"],
    ["a token with a null character", "exit 0", "secret\0token", "Cloudflared error: Token is not valid"],
    ["a token that is far too long", "exit 0", "install ".repeat(20_000), "Cloudflared error: Token is not valid"],
])("%s is reported and starts nothing", async (_name, script, token, message) => {
    const { run, events } = makeTunnel(script);
    await run((tunnel) => tunnel.start(token));
    expect(events).toEqual([["cloudflared_errorMessage", message]]);
    expect(await run(({ isInstalled }) => isInstalled)).toBe(script !== null);
    expect(await run(({ isRunning }) => isRunning)).toBeNull();
    // Only a token that can be one is stored.
    expect(await run(({ storedToken }) => storedToken)).toBe(token === "token" ? token : null);
});

test("a program that cannot be started is reported without the token", async () => {
    const { run, events } = makeTunnel("exit 0");
    using _spawn = spyOn(Bun, "spawn").mockImplementation(() => {
        throw new Error("env TUNNEL_TOKEN is token-1");
    });
    await run((tunnel) => tunnel.start("token-1"));
    expect(events).toEqual([["cloudflared_errorMessage", "Cloudflared error: cloudflared cannot be started"]]);
});

test("a blank token does not replace the stored one", async () => {
    const { run, events, waitFor } = makeTunnel("exit 0");
    await run((tunnel) => tunnel.start("stored"));
    await waitFor("cloudflared_message", "Stopped cloudflared");
    await run((tunnel) => tunnel.start("   "));
    expect(events.at(-1)).toEqual(["cloudflared_errorMessage", "Cloudflared error: Token is not set"]);
    expect(await run(({ storedToken }) => storedToken)).toBe("stored");
});

test.each([
    ["not valid", "bad\0token"],
    ["blank", "   "],
])("a token of the configuration that is %s is ignored, and the stored one is used", async (_name, configured) => {
    const first = makeTunnel("exit 0");
    await first.run((tunnel) => tunnel.start("stored"));
    await first.waitFor("cloudflared_message", "Stopped cloudflared");
    const second = makeTunnel(reportToken, configured);
    await second.run(({ startAutomatically }) => startAutomatically);
    expect(await runs()).toBe("tunnel --no-autoupdate run | stored\n");
    await second.run(({ stop }) => stop);
});

test("a second start is refused until a stop, and the end of the old process says nothing about the new one", async () => {
    const { run, events, waitFor } = makeTunnel(
        `trap 'sleep 0.2; exit 0' INT; echo $$ >> "$(dirname "$0")/runs"; echo ready >&2; while :; do sleep 0.05; done`
    );
    await run((tunnel) => tunnel.start("token-1"));
    await waitFor("cloudflared_errorMessage", "ready\n");
    await run((tunnel) => tunnel.start("token-2"));
    expect(events.at(-1)).toEqual(["cloudflared_errorMessage", "Already started"]);

    await run(({ stop }) => stop);
    await run((tunnel) => tunnel.start("token-3"));
    await waitForSilentEnd(Number(readRuns()[0]));
    expect(await run(({ isRunning }) => isRunning)).toBe(true);
    await run(({ stop }) => stop);
    await waitFor("cloudflared_message", "Stopped cloudflared");
    expect(await run(({ isRunning }) => isRunning)).toBe(false);
});

test("the token of the configuration is stored and used, and without one the stored token", async () => {
    const first = makeTunnel(reportToken, "configured");
    await first.run(({ startAutomatically }) => startAutomatically);
    await first.run(({ stop }) => stop);
    const second = makeTunnel(reportToken);
    await second.run(({ startAutomatically }) => startAutomatically);
    await second.run(({ stop }) => stop);
    await second.run(({ removeToken }) => removeToken);
    const third = makeTunnel(reportToken);
    await third.run(({ startAutomatically }) => startAutomatically);
    expect(third.events).toEqual([]);
});

test("the token is left out of the output of the server", async () => {
    const written: Array<string> = [];
    const outputs = [process.stdout, process.stderr].map((stream) =>
        spyOn(stream, "write").mockImplementation((text) => {
            written.push(String(text));
            return true;
        })
    );
    try {
        const { run, waitFor } = makeTunnel('echo "out $TUNNEL_TOKEN"; echo "error $TUNNEL_TOKEN" >&2');
        await run((tunnel) => tunnel.start("token-1"));
        await waitFor("cloudflared_message", "Stopped cloudflared");
    } finally {
        outputs.forEach((output) => output.mockRestore());
    }
    expect(written.sort()).toEqual(["error [redacted]\n", "out [redacted]\n"]);
});

const stubborn = `trap '' INT; echo $$ >> "$(dirname "$0")/runs"; while :; do sleep 0.05; done`;

test("no process outlives the server, also one that ignores its stop", async () => {
    const { run, waitFor, dispose } = makeTunnel(stubborn);
    await run((tunnel) => tunnel.start("token-1"));
    await waitForRuns(1);
    await run(({ stop }) => stop);
    await run((tunnel) => tunnel.start("token-2"));
    const pids = (await waitForRuns(2)).map(Number);
    expect(pids.map(isAlive)).toEqual([true, true]);
    await waitFor("cloudflared_message", "Stopping cloudflared");
    await dispose();
    expect(pids.map(isAlive)).toEqual([false, false]);
});

test("nothing is started while the server ends the tunnel", async () => {
    const { run, dispose } = makeTunnel(
        `cd "$(dirname "$0")"; trap 'echo stop >> stops' INT; echo $$ >> runs; while :; do sleep 0.05; done`
    );
    const tunnel = await run(Effect.succeed);
    await run(({ start }) => start("token-1"));
    await waitForRuns(1);
    await run(({ stop }) => stop);
    await waitForLines("stops", 1);
    const end = dispose();
    await waitForLines("stops", 2);
    await Effect.runPromise(tunnel.start("token-2"));
    await end;
    expect(readRuns()).toHaveLength(1);
});

test("the late end of an old process does not say that a newer one has ended", async () => {
    const { run, events, waitFor } = makeTunnel(stubborn);
    await run((tunnel) => tunnel.start("token-1"));
    await waitForRuns(1);
    await run(({ stop }) => stop);
    await run((tunnel) => tunnel.start("token-2"));
    const [first, second] = (await waitForRuns(2)).map(Number);
    await run(({ stop }) => stop);
    const ends = () => events.filter(([, value]) => value === "Stopped cloudflared").length;

    process.kill(Number(first), "SIGKILL");
    await waitForSilentEnd(Number(first));
    expect([ends(), await run(({ isRunning }) => isRunning)]).toEqual([0, true]);
    process.kill(Number(second), "SIGKILL");
    await waitFor("cloudflared_message", "Stopped cloudflared");
    // A second message would be wrong.
    await Bun.sleep(300);
    expect([ends(), await run(({ isRunning }) => isRunning)]).toEqual([1, false]);
});
