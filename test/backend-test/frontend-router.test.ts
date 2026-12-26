import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { handleFrontendRequest } from "@/server/routers/frontend-router";
import { FrontendFiles } from "@/server/services/frontend-files";

const directory = fs.mkdtempSync(path.join(os.tmpdir(), "frontend-router-"));
const runtime = ManagedRuntime.make(FrontendFiles.layerFromDirectory(directory, false));

const answer = (pathname: string, init: RequestInit = {}, disableFrameSameOrigin = false) =>
    runtime.runPromise(
        handleFrontendRequest(new Request(`http://localhost${pathname}`, init), { disableFrameSameOrigin })
    );

beforeAll(() => {
    for (const name of ["index.html", "app.js", "app.js.br", "icon.svg", "LICENSE", "old.js", "old.js.br"]) {
        fs.writeFileSync(path.join(directory, name), `content of ${name}`);
    }
});

afterAll(async () => {
    await runtime.dispose();
    fs.rmSync(directory, { recursive: true });
});

test("a page gets the document, and a file its content and type", async () => {
    const expected: Array<[string, string, string | null]> = [
        ["/dashboard/1", "content of index.html", "text/html; charset=utf-8"],
        ["/icon.svg", "content of icon.svg", "image/svg+xml"],
        ["/LICENSE", "content of LICENSE", null],
    ];
    for (const [pathname, body, type] of expected) {
        const response = await answer(pathname);
        expect([pathname, await response?.text(), response?.headers.get("x-frame-options")]).toEqual([
            pathname,
            body,
            "SAMEORIGIN",
        ]);
        if (type !== null) {
            expect(response?.headers.get("content-type")).toBe(type);
        }
    }
    expect((await answer("/icon.svg", {}, true))?.headers.get("x-frame-options")).toBeNull();
});

test("everything else is left to the next handler", async () => {
    for (const pathname of ["/nope", "/icon%2esvg", "/icon.svg/", "/toString", "//icon.svg"]) {
        expect([pathname, await answer(pathname)]).toEqual([pathname, null]);
    }
    expect(await answer("/icon.svg", { method: "POST" })).toBeNull();
});

test("a file that is gone since the start is left to the next handler", async () => {
    const init = { headers: { "Accept-Encoding": "br" } };
    // The runtime lists the files with the first request.
    expect((await answer("/old.js", init))?.headers.get("content-encoding")).toBe("br");
    fs.rmSync(path.join(directory, "old.js.br"));
    const uncompressed = await answer("/old.js", init);
    expect([await uncompressed?.text(), uncompressed?.headers.get("content-encoding")]).toEqual([
        "content of old.js",
        null,
    ]);
    fs.rmSync(path.join(directory, "old.js"));
    for (const method of ["GET", "HEAD"]) {
        expect([method, await answer("/old.js", { ...init, method })]).toEqual([method, null]);
    }
});

test("Brotli is sent only to a client that accepts it", async () => {
    const accepts: Array<[string, boolean]> = [
        ["br", true],
        ["gzip, BR", true],
        ["gzip;q=1.0 , br ; q=0.001", true],
        ["", false],
        ["gzip, brotli", false],
        ["br;q=0", false],
        ["br ; Q = 0.000, gzip", false],
    ];
    for (const [header, isAccepted] of accepts) {
        const response = await answer("/app.js", { headers: { "Accept-Encoding": header } });
        expect([header, await response?.text(), response?.headers.get("content-encoding")]).toEqual([
            header,
            isAccepted ? "content of app.js.br" : "content of app.js",
            isAccepted ? "br" : null,
        ]);
    }
    const uncompressed = await answer("/icon.svg", { headers: { "Accept-Encoding": "br" } });
    expect(uncompressed?.headers.get("content-encoding")).toBeNull();
});
