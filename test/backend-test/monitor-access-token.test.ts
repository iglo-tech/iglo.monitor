import { afterEach, beforeEach, expect, test } from "bun:test";
import { createSocketHandlers } from "@/../test/backend-test/socket-handler-harness";
import { checksOf, makeRunner } from "@/../test/monitor-checks";
import { loadMonitor } from "@/../test/monitors";
import { DOWN } from "@/constants";

const TOKEN = "fetched-access-token";

let handlers: Awaited<ReturnType<typeof createSocketHandlers>>;

beforeEach(async () => {
    handlers = await createSocketHandlers();
});

afterEach(() => handlers.dispose());

/** A monitor whose target shows the authorization that it got. */
async function monitorWithToken() {
    const { store } = handlers;
    const seen: Array<string | null> = [];
    const grants = { count: 0 };
    const service = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(request) {
            if (new URL(request.url).pathname === "/token") {
                grants.count++;
                return Response.json({ access_token: TOKEN, token_type: "Bearer", expires_in: 3600 });
            }
            const authorization = request.headers.get("Authorization");
            seen.push(authorization);
            return Response.json({ sent: authorization });
        },
    });
    await store.exec(
        `INSERT INTO monitor (id, name, user_id, interval, type, url, method, timeout, maxretries, auth_method,
            oauth_auth_method, oauth_token_url, oauth_client_id, oauth_client_secret, json_path, json_path_operator,
            expected_value)
         VALUES (1, 'api', 1, 60, 'json-query', ?, 'GET', 5, 0, 'oauth2-cc', 'client_secret_basic', ?, 'client',
            'client-secret', 'sent', '==', 'nothing')`,
        [service.url.href, new URL("/token", service.url).href]
    );
    return { seen, grants, [Symbol.dispose]: () => void service.stop(true) };
}

test("an access token outlives a change of the settings, and no message shows it", async () => {
    const { heartbeats, server, store } = handlers;
    using service = await monitorWithToken();
    const monitor = await loadMonitor(store, 1);
    const check = checksOf(monitor, { heartbeats, server });

    await check();
    monitor.expected_value = "something else";
    await check();

    expect(service.seen).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
    expect(service.grants.count).toBe(1);
    const beats = await store.getAll("SELECT status, msg FROM heartbeat ORDER BY id");
    expect(beats.map(({ status }) => status)).toEqual([DOWN, DOWN]);
    expect(String(beats[1].msg)).toContain("something else");
    expect(JSON.stringify(beats)).not.toContain(TOKEN);
});

test("an access token outlives a suspension, but not a new load", async () => {
    using service = await monitorWithToken();
    await using runner = makeRunner(handlers);
    const monitor = await runner.load(1);

    await runner.checkOnce(monitor);
    await runner.checkOnce(monitor);
    expect(service.seen).toEqual([`Bearer ${TOKEN}`, `Bearer ${TOKEN}`]);
    expect(service.grants.count).toBe(1);

    await runner.checkOnce(await runner.load(1));
    expect(service.grants.count).toBe(2);
});
