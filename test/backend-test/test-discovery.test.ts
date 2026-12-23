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

test("accepts files that use the name test without defining a test", () => {
    write(
        "test/integration-test/new/harness.ts",
        'import { afterEach, expect } from "bun:test";\nafterEach(() => {});\n'
    );
    write("src/operator.ts", "export class Operator {\n    test(value: string) {\n        return !!value;\n    }\n}\n");
    write(
        "test/e2e/fixtures.ts",
        'import { test as base } from "@playwright/test";\nexport const test = base.extend({});\n'
    );
    write("scripts/template.ts", 'export const text = `import { test } from "bun:test";\ntest("a", () => {});`;\n');
    write("scripts/callback.ts", "export function run(test: (name: string) => void) {\n    test('a');\n}\n");
    expect(runBackend()).toMatchObject({ exitCode: 0, stderr: expect.stringContaining("1 pass") });
}, 30_000);

test.each([
    [
        "a harness with a test",
        "test/backend-test/harness.ts",
        'import { test } from "bun:test";\ntest("a", () => {});\n',
    ],
    [
        "a renamed import",
        "test/backend-test/helper.ts",
        'import { it as spec } from "bun:test";\nspec("a", () => {});\n',
    ],
    [
        "a namespace import",
        "test/backend-test/helper.ts",
        'import * as bun from "bun:test";\nbun.test("a", () => {});\n',
    ],
    ["a re-export", "test/backend-test/helper.ts", 'export { test } from "bun:test";\n'],
    ["global test functions", "test/backend-test/checks.ts", 'describe.skip("a", () => {});\n'],
    [
        "a global test in a loop",
        "test/backend-test/checks.ts",
        'for (const name of ["a"]) {\n    test(name, () => {});\n}\n',
    ],
    [
        "a misnamed Playwright spec",
        "test/e2e/specs/foo-spec.ts",
        'import { expect, test } from "@playwright/test";\ntest("a", () => expect(1).toBe(1));\n',
    ],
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

test("rejects a test that depends on the CI variable, except in the Docker group", () => {
    const content = 'import { test } from "bun:test";\ntest.skipIf(!!process.env.CI)("a", () => {});\n';
    write("test/backend-test/docker/a.test.ts", content);
    expect(runBackend().exitCode).toBe(0);
    write("test/backend-test/a.test.ts", content);
    const { exitCode, stderr } = runBackend();
    expect(exitCode).toBe(1);
    expect(stderr).toContain("test/backend-test/a.test.ts: do not read the CI variable.");
}, 30_000);

test("rejects a symbolic link to a test and a test outside the test directories", () => {
    fs.symlinkSync("real.test.ts", path.join(root, "test/backend-test/link.test.ts"));
    write("src/lost.test.ts", "");
    const { exitCode, stderr } = runBackend();
    expect(exitCode).toBe(1);
    expect(stderr).toContain("test/backend-test/link.test.ts: replace the symbolic link");
    expect(stderr).toContain("src/lost.test.ts: move it.");
}, 30_000);
