import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { accounts, createSocketHandlers, duringPasswordCheck } from "@/../test/backend-test/socket-handler-harness";
import type { Client } from "@/../test/backend-test/socket-handler-harness";
import { DatabaseMaintenance } from "@/server/database-maintenance";
import passwordHash from "@/server/password-hash";
import { SettingsStore } from "@/server/services/settings-store";
import { Tunnel } from "@/server/services/tunnel";
import { cloudflaredSocketHandler } from "@/server/socket-handlers/cloudflared-socket-handler";

const { admin, other } = accounts;

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;
let calls: Array<unknown>;

beforeEach(async () => {
    handlers = await createSocketHandlers();
    calls = [];
});

afterEach(() => handlers.dispose());

async function connect(account: typeof admin) {
    const client = await handlers.connect();
    await client.loginAs(account);
    const tunnel = Layer.mock(Tunnel, {
        isInstalled: Effect.succeed(true),
        isRunning: Effect.succeed(false),
        storedToken: Effect.succeed("stored-token"),
        start: (token) => Effect.sync(() => calls.push(["start", token])),
        stop: Effect.sync(() => calls.push("stop")),
    });
    const services = Layer.merge(tunnel, SettingsStore.layer);
    cloudflaredSocketHandler(
        client.socket,
        { runPromise: (effect) => handlers.repositories.runPromise(Effect.provide(effect, services)) },
        handlers.realtime
    );
    return client;
}

/** Sends an event whose reply does not matter, and waits for its work. */
const send = ({ socket }: Client, event: string, args: Array<unknown> = []) =>
    handlers.repositories.runPromise(DatabaseMaintenance.use((gate) => gate.run(socket.dispatch(event, args))));

const tokensOf = ({ received }: Client) => received.filter((message) => message.includes("stored-token")).length;

test("only the clients of the account that opens the page get the token", async () => {
    const [stranger, client] = [await connect(other), await connect(admin)];
    await send(stranger, "cloudflared_join");
    expect([tokensOf(stranger), tokensOf(client)]).toEqual([1, 0]);
    await send(client, "cloudflared_join");
    expect([tokensOf(stranger), tokensOf(client)]).toEqual([1, 1]);
});

test("a stop has a limit of attempts, and a wrong password stops nothing", async () => {
    const client = await connect(admin);
    const verify = spyOn(passwordHash, "verify").mockReturnValue(Effect.succeed(false));
    const stop = () => client.request("cloudflared_stop", "wrong");
    const answers = await Promise.all(Array.from({ length: 31 }, stop));
    verify.mockRestore();
    expect(answers.filter(({ msg }) => msg === "Incorrect current password")).toHaveLength(30);
    expect(answers.at(-1)).toEqual({ ok: false, msg: "Too frequently, try again later." });
    expect(calls).toEqual([]);
});

test("a correct password stops the tunnel, but not after a logout during its check", async () => {
    const client = await connect(admin);
    await send(client, "cloudflared_stop", [admin.password, () => calls.push("answer")]);
    expect(calls).toEqual(["stop"]);
    const check = duringPasswordCheck(() => client.request("logout"));
    try {
        const answer = await client.request("cloudflared_stop", admin.password);
        expect(answer).toEqual({ ok: false, msg: "You are not logged in." });
    } finally {
        check.mockRestore();
    }
    expect(calls).toEqual(["stop"]);
});

test("a start without a token reaches the tunnel, which reports it", async () => {
    const client = await connect(admin);
    await send(client, "cloudflared_start");
    expect(calls).toEqual([["start", undefined]]);
});
