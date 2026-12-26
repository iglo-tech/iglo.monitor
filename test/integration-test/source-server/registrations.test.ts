import { expect, onTestFinished, setDefaultTimeout, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { openEvents, sessionEvents } from "@/../test/integration-test/contracts/events";
import { ContractServer, until } from "@/../test/integration-test/contracts/harness";

setDefaultTimeout(60_000);

async function startWithRegistrations() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-registrations-"));
    onTestFinished(() => fs.rmSync(directory, { recursive: true, force: true }));
    const file = path.join(directory, "registrations");
    const { server } = await ContractServer.startWithAdmin({
        env: {
            BUN_OPTIONS: `--preload=${path.join(import.meta.dirname, "preload-registrations.ts")}`,
            TEST_REGISTRATIONS: file,
        },
    });
    const read = () => fs.readFileSync(file, "utf8").trim().split("\n");
    return { server, read };
}

// A client cannot see a second listener of an event without a reply, or of one that repeats a harmless write.
// This check looks inside the server, so it is not part of the contract suite.
test("a socket gets one listener for every event, also after a login", async () => {
    const { server, read } = await startWithRegistrations();
    await server.during(async () => {
        const sockets = new Map<string, Array<string>>();
        for (const line of read()) {
            const [id, event] = line.split(" ");
            sockets.set(id, [...(sockets.get(id) ?? []), event].sort());
        }
        const expected = [...Object.keys(sessionEvents), ...openEvents, "disconnect"].sort();
        expect([...sockets.values()]).toEqual([expected]);
    });
});

test("every event that needs a login refuses a client without one before it waits for anything", async () => {
    const { server, read } = await startWithRegistrations();
    await server.during(async () => {
        const refusing = read()
            .map((line) => line.split(" "))
            .filter(([, , refuses]) => refuses === "refuses")
            .map(([, event]) => event);
        expect(refusing.sort()).toEqual(Object.keys(sessionEvents).sort());
    });
});

test("the server forgets a client that closes its connection, and only that one", async () => {
    const { server, read } = await startWithRegistrations();
    await server.during(async () => {
        const visitor = await server.connect();
        const [id] = read().at(-1)?.split(" ") ?? [];
        const ended = () => read().filter((line) => line.endsWith(" runs-disconnect"));
        expect(ended()).toEqual([]);
        visitor.close();
        await until(() => ended().length > 0, "the end of the connection");
        expect(ended()).toEqual([`${id} runs-disconnect`]);
    });
});
