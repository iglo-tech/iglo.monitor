/* oxlint-disable typescript/await-thenable -- Bun's types do not say that a `rejects` matcher returns a promise. */
import { afterAll, expect, test } from "bun:test";
import { get, post, request } from "@/server/http-client";

const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: (received) => new Response(received.url) });
afterAll(() => server.stop(true));
const host = `127.0.0.1:${server.port}`;

const refusal = { code: "ERR_INVALID_HTTP_URL", message: "Request URL must use HTTP or HTTPS" };

test.each([host, `${host}/path`, ` ${host} `])("%p is requested over HTTP", async (url) => {
    const { data } = await request({ url });
    expect(data).toBe(new URL(`http://${url.trim()}`).href);
});

test.each(["127.0.0.1", `//${host}`, "[::1]:80", `user:1@${host}`, "127.0.0.1:99999", ""])(
    "%p is refused",
    async (url) => {
        await expect(request({ url })).rejects.toMatchObject(refusal);
    }
);

// Nothing should store one, but notifications that have it are delivered.
test("a list with one full address is still an address", async () => {
    for (const list of [[`http://${host}/hook`], [[`http://${host}/hook`]]]) {
        expect((await get(list)).data).toBe(`http://${host}/hook`);
        expect((await post(list, {})).data).toBe(`http://${host}/hook`);
    }
});

test.each([[[host]], [[{ toString: "text" }]], [{ toString: "text" }], [{}], [[]], [5], [true], [null]])(
    "%j is refused with the same error as a text that is not an address",
    async (value) => {
        await expect(get(value)).rejects.toMatchObject(refusal);
        await expect(post(value, {})).rejects.toMatchObject(refusal);
    }
);
