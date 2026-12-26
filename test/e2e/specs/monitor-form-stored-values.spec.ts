import { execFileSync } from "node:child_process";
import path from "node:path";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { dataDir } from "../../../config/playwright.config";
import { login, restoreSqliteSnapshot } from "../util-test";

type Value = string | number | null;
type Row = Record<string, Value>;

function query(sql: string, values: Array<Value> = []) {
    const code = [
        'import { Database } from "bun:sqlite";',
        "const [file, sql, values] = process.argv.slice(-3);",
        "const db = new Database(file);",
        'db.run("PRAGMA busy_timeout = 5000");',
        "console.log(JSON.stringify(db.query(sql).all(...JSON.parse(values))));",
        "db.close();",
    ].join("\n");
    const file = path.join(dataDir, "kuma.db");
    const rows: Array<Row> = JSON.parse(
        execFileSync("bun", ["-e", code, file, sql, JSON.stringify(values)], { encoding: "utf8" })
    );
    return rows;
}

const storedMonitors = () => query("SELECT * FROM monitor ORDER BY id");

/** Values for fields of all types, also those that the form of the type does not show. */
const filled = {
    active: 0,
    user_id: 1,
    description: "A description",
    url: "https://monitored.test/",
    hostname: "monitored.test",
    interval: 120,
    retry_interval: 90,
    maxretries: 2,
    timeout: 17,
    keyword: "keyword",
    body: '{\n    "a": 1\n}',
    headers: '{\n    "x-test": "1"\n}',
    basic_auth_user: "user",
    basic_auth_pass: "password",
    bearer_token: "token",
    accepted_statuscodes_json: '["200-299","301"]',
    dns_resolve_type: "MX",
    dns_resolve_server: "192.0.2.1",
    docker_container: "container",
    push_token: "abcdefghijklmnopqrstuvwxyz012345",
    mqtt_topic: "topic",
    mqtt_username: "mqtt-user",
    mqtt_password: "mqtt-password",
    mqtt_success_message: "message",
    mqtt_websocket_path: "/path",
    mqtt_check_type: "keyword",
    database_query: '{ "ping": 1 }',
    grpc_url: "grpc.test:443",
    grpc_protobuf: "message",
    grpc_method: "Check",
    grpc_service_name: "Health",
    radius_username: "radius-user",
    radius_password: "radius-password",
    radius_secret: "radius-secret",
    radius_called_station_id: "called",
    radius_calling_station_id: "calling",
    game: "minecraft",
    json_path: "$.a",
    json_path_operator: "contains",
    expected_value: "expected",
    kafka_producer_topic: "kafka-topic",
    kafka_producer_message: "kafka-message",
    kafka_producer_brokers: '["kafka.test:9092"]',
    kafka_producer_sasl_options: '{"mechanism":"plain","username":"kafka-user","password":"kafka-password"}',
    rabbitmq_nodes: '["https://rabbit.test"]',
    rabbitmq_username: "rabbit-user",
    rabbitmq_password: "rabbit-password",
    snmp_oid: "1.3.6.1",
    snmp_version: "1",
    smtp_security: "starttls",
    system_service_name: "service",
    location: "world",
    subtype: "ping",
    protocol: "TCP",
    conditions: "[]",
    response_max_length: 512,
} satisfies Row;

const connections = new Map([
    ["sqlserver", "Server=database.test;Database=db;User Id=user;Password=password"],
    ["mongodb", "mongodb://user:password@database.test/db"],
    ["mysql", "mysql://user:password@database.test/db"],
    ["oracledb", "database.test:1521/db"],
    ["postgres", "postgres://user:password@database.test/db"],
    ["redis", "redis://user:password@database.test:6379"],
]);

/** The other types show no port, so the form must send `null` for it. */
const portTypes = new Set([
    "port",
    "dns",
    "steam",
    "gamedig",
    "mqtt",
    "radius",
    "smtp",
    "snmp",
    "sip-options",
    "globalping",
]);

const bodyTypes = new Set(["http", "keyword", "json-query"]);

/** What only one type can have, or must have in another form. */
function ownValues(type: string) {
    return {
        type,
        name: `Saved ${type}`,
        database_connection_string: connections.get(type) ?? "connection",
        http_body_encoding: bodyTypes.has(type) ? "json" : null,
        port: portTypes.has(type) ? 4321 : null,
        docker_host: type === "docker" ? 1 : null,
        ...(type === "mqtt" && { hostname: "mqtt://monitored.test" }),
        ...(type === "websocket-upgrade" && { url: "wss://monitored.test/", accepted_statuscodes_json: '["1000"]' }),
    };
}

const typeSelect = (page: Page) => page.getByTestId("monitor-type-select");

/** Adds a monitor of every type that the form offers, and returns their rows. */
async function addMonitors(page: Page) {
    const types = await typeSelect(page)
        .locator("option")
        .evaluateAll((options) => options.map((option) => option.getAttribute("value") ?? ""));
    expect(types.length).toBeGreaterThan(20);
    query(
        "INSERT INTO docker_host (id, user_id, name, docker_type, docker_daemon) VALUES (1, 1, 'd', 'tcp', 'tcp://docker.test')"
    );
    const rows = types.map((type) => ({ ...filled, ...ownValues(type) }));
    const columns = Object.keys(rows[0] ?? {});
    const places = `(${columns.map(() => "?").join(", ")})`;
    query(
        `INSERT INTO monitor (${columns.join(", ")}) VALUES ${rows.map(() => places).join(", ")}`,
        rows.flatMap((row) => Object.values(row))
    );
    return storedMonitors();
}

interface Monitor {
    type?: string;
    port?: number | string | null;
}

interface Frame {
    type: string;
    id?: string;
    event?: string;
    args?: Array<Monitor & { monitor?: Monitor; ok?: boolean }>;
}

/** Collects the monitors that the page loads and those that it sends to be saved. */
function recordMonitors(page: Page) {
    const events = new Map<string, string>();
    const loaded: Array<Monitor> = [];
    const sent: Array<Monitor> = [];
    const answers: Array<{ ok?: boolean }> = [];
    page.on("websocket", (socket) => {
        socket.on("framesent", ({ payload }) => {
            const { id = "", event, args = [] }: Frame = JSON.parse(String(payload));
            events.set(id, event ?? "");
            if (event === "editMonitor") {
                sent.push(args[0] ?? {});
            }
        });
        socket.on("framereceived", ({ payload }) => {
            const { type, id = "", args = [] }: Frame = JSON.parse(String(payload));
            const event = type === "reply" ? events.get(id) : undefined;
            if (event === "getMonitor") {
                loaded.push(args[0]?.monitor ?? {});
            } else if (event === "editMonitor") {
                answers.push(args[0] ?? {});
            }
        });
    });
    return { loaded, sent, answers };
}

/** Opens the form without loading the page again. */
async function openForm(page: Page, { id, name, type }: Row) {
    await page.locator(`a.item[href="/dashboard/${id}"]`).click();
    await page.locator(`a[href="/edit/${id}"]`).click();
    await expect(page.getByTestId("friendly-name-input")).toHaveValue(String(name));
    await expect(typeSelect(page)).toHaveValue(String(type));
}

test.describe("Stored values of an edited monitor", () => {
    let monitors: Array<Row>;
    let recorded: ReturnType<typeof recordMonitors>;

    /** Saves the form. The server keeps a field that is left out, so the form has to send every field that it got. */
    async function save(page: Page) {
        const { loaded, sent, answers } = recorded;
        const before = loaded.at(-1) ?? {};
        const count = answers.length;
        await page.getByTestId("save-button").click();
        await expect
            .poll(() => answers.slice(count), { intervals: [25] })
            .toEqual([expect.objectContaining({ ok: true })]);
        const payload = sent.at(-1) ?? {};
        expect(Object.keys(before)).toContain("port");
        expect(Object.keys(before).filter((field) => !(field in payload))).toEqual([]);
        return payload;
    }

    test.beforeEach(async ({ page }) => {
        await restoreSqliteSnapshot();
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.goto("./add");
        await login(page);
        await expect(typeSelect(page)).toBeVisible();
        monitors = await addMonitors(page);
        recorded = recordMonitors(page);
        await page.goto("./dashboard");
    });

    test("stay as they are when the type is changed and changed back", async ({ page }) => {
        test.setTimeout(90_000);
        for (const monitor of monitors) {
            await test.step(String(monitor.type), async () => {
                await openForm(page, monitor);
                await typeSelect(page).selectOption(monitor.type === "manual" ? "group" : "manual");
                await typeSelect(page).selectOption(String(monitor.type));
                if (monitor.type === "gamedig") {
                    // The game is a required field, and it stays empty until the server has sent the list of games.
                    await expect(page.locator("#game")).toHaveValue(String(monitor.game));
                }
                await save(page);
            });
        }
        // Only the default timeout of the chosen type replaces a value.
        const timeouts = new Map([
            ["snmp", 5],
            ["ping", 10],
            ["kafka-producer", 1],
        ]);
        expect(storedMonitors()).toEqual(
            monitors.map((monitor) => ({ ...monitor, timeout: timeouts.get(String(monitor.type)) ?? 48 }))
        );
    });

    test("stay as they are when nothing is changed", async ({ page }) => {
        const types = new Set(["http", "docker", "group", "rabbitmq"]);
        for (const monitor of monitors.filter(({ type }) => types.has(String(type)))) {
            await openForm(page, monitor);
            await save(page);
        }
        expect(recorded.sent).toHaveLength(types.size);
        expect(storedMonitors()).toEqual(monitors);
    });

    test("lose an emptied port with the change to a type without one", async ({ page }) => {
        const dns = monitors.find(({ type }) => type === "dns") ?? {};
        await openForm(page, dns);
        await page.locator("#port").fill("");
        await typeSelect(page).selectOption("manual");
        expect(await save(page)).toMatchObject({ type: "manual", port: null });
        const after = storedMonitors().find(({ id }) => id === dns.id);
        expect(after).toMatchObject({ type: "manual", port: null, hostname: "monitored.test" });
    });
});
