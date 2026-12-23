import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const scripts = path.resolve(import.meta.dirname, "../../scripts/test");
let root = "";

function write(file: string, content: string) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
}

/** Runs one real test file, unless the search for test files fails first. */
function runBackend() {
    const { exitCode, stderr } = Bun.spawnSync([process.execPath, "scripts/test/run-backend.ts", "parallel"], {
        cwd: root,
    });
    return { exitCode, stderr: stderr.toString() };
}

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "test-discovery-"));
    fs.cpSync(scripts, path.join(root, "scripts/test"), { recursive: true });
    write("test/backend-test/real.test.ts", 'import { test } from "bun:test";\ntest("runs", () => {});\n');
});

afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

test("accepts a shared harness with hooks, a method called test, and a Playwright helper", () => {
    write(
        "test/integration-test/new/harness.ts",
        'import { afterEach, expect } from "bun:test";\nafterEach(() => {});\n'
    );
    write("src/operator.ts", "export class Operator {\n    test(value: string) {\n        return !!value;\n    }\n}\n");
    write(
        "test/e2e/helper.ts",
        'import { expect } from "@playwright/test";\nimport type { Page } from "@playwright/test";\n'
    );
    expect(runBackend()).toMatchObject({ exitCode: 0, stderr: expect.stringContaining("1 pass") });
}, 30_000);

test.each([
    ["a harness with a test", "test/backend-test/harness.ts", 'import { afterEach, test } from "bun:test";\n'],
    [
        "a namespace import",
        "test/backend-test/helper.ts",
        'import * as bun from "bun:test";\nbun.test("a", () => {});\n',
    ],
    ["global test functions", "test/backend-test/checks.ts", 'describe.skip("a", () => {});\n'],
    ["a misnamed Playwright spec", "test/e2e/specs/foo-spec.ts", 'import { expect, test } from "@playwright/test";\n'],
])(
    "rejects %s",
    (_name, file, content) => {
        write(file, content);
        const { exitCode, stderr } = runBackend();
        expect(exitCode).toBe(1);
        expect(stderr).toContain(`${file}: rename it to *.test.ts`);
    },
    30_000
);

test("rejects a symbolic link to a test and a test outside the test directories", () => {
    fs.symlinkSync("real.test.ts", path.join(root, "test/backend-test/link.test.ts"));
    write("src/lost.test.ts", "");
    const { exitCode, stderr } = runBackend();
    expect(exitCode).toBe(1);
    expect(stderr).toContain("test/backend-test/link.test.ts: replace the symbolic link");
    expect(stderr).toContain("src/lost.test.ts: move it.");
}, 30_000);
