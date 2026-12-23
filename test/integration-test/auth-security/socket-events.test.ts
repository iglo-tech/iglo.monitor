import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
    connectRealtime,
    ctx,
    projectRoot,
    registerCleanup,
    startApp,
} from "@/../test/integration-test/auth-security/harness";

registerCleanup();

const notLoggedIn = { ok: false, msg: "You are not logged in." };

async function start() {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "iglo-monitor-socket-events-"));
    Object.assign(ctx, { dataDir });
    const port = await startApp();
    const visitor = await connectRealtime(port, undefined);
    const admin = await connectRealtime(port, undefined);
    const credentials = { username: "admin", password: "contract-password-1", token: "" };
    expect(await admin.request("setup", credentials.username, credentials.password)).toMatchObject({ ok: true });
    expect(await admin.request("login", credentials)).toMatchObject({ ok: true });
    return { dataDir, visitor, admin };
}

test("getPushExample accepts only the known example types", async () => {
    const { dataDir, visitor, admin } = await start();
    expect(await visitor.request("getPushExample", "php")).toEqual(notLoggedIn);

    const examplesDir = path.join(projectRoot, "src/server/assets/push-examples");
    const types = fs
        .readdirSync(examplesDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name);
    expect(types).toHaveLength(9);
    const refused = { ok: false, msg: "Unknown push example." };
    const knownReplies = await Promise.all(types.map((type) => admin.request("getPushExample", type)));
    for (const reply of knownReplies) {
        expect(reply).not.toEqual(refused);
    }

    const marker = path.join(dataDir, "marker");
    fs.writeFileSync(`${marker}.json`, JSON.stringify("marker"));
    const traversal = `${"../".repeat(20)}${marker}`;
    const unknown = [
        traversal,
        `php/${traversal}`,
        [traversal],
        encodeURIComponent(traversal),
        encodeURIComponent(encodeURIComponent(traversal)),
        traversal.replaceAll("/", "\\"),
        traversal.replaceAll(".", "\u2024"),
        marker,
        "javascript-fetch/package",
        "javascript-fetch%2Fpackage",
        "./php",
        "php/",
        "php\0",
        " php",
        "PHP",
        "..",
        "",
        "unknown",
        "constructor",
        "__proto__",
        ["php"],
        { toString: "php" },
        0,
        null,
    ];
    const replies = await Promise.all(unknown.map((type) => admin.request("getPushExample", type)));
    expect(replies).toEqual(unknown.map(() => refused));
}, 60_000);
