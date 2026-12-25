import { afterAll, beforeAll, expect, test } from "bun:test";
import { ContractServer, credentials, until } from "./harness";
import type { Client } from "./harness";

let server: ContractServer;
let client: Client;

beforeAll(async () => {
    ({ server, client } = await ContractServer.startWithAdmin());
}, 90_000);
afterAll(() => server.dispose());

test("a stop answers the logins that wait at once, and finishes the two checks that run", async () => {
    const memoryCost = 131_072;
    // The checks take long enough that none of them is done before the stop.
    const slowHash = await Bun.password.hash(credentials.password, {
        algorithm: "argon2id",
        memoryCost,
        timeCost: 10,
    });
    server.execute("UPDATE user SET password = ?", slowHash);
    const before = server.memory();
    const logins = Array.from({ length: 8 }, () => client.request("login", { ...credentials, password: "wrong" }));
    // The server has all of them once it has answered this.
    await client.settle();
    // Two checks run once the server uses more memory than one of them takes.
    await until(() => server.memory() - before > 1.5 * memoryCost, "two checks did not start");
    const restarted = server.restart();
    const answers = await Promise.all(logins);
    await restarted;

    const busy = { ok: false, msg: "The server is busy. Try again in a moment." };
    const incorrect = { ok: false, msg: "authIncorrectCreds", msgi18n: true };
    expect(answers).toEqual([incorrect, incorrect, ...Array.from({ length: 6 }, () => busy)]);
}, 60_000);
