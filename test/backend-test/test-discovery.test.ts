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
    fs.symlinkSync(path.resolve(scripts, "../../node_modules"), path.join(root, "node_modules"));
    write("test/backend-test/real.test.ts", 'import { test } from "bun:test";\ntest("runs", () => {});\n');
});

afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

const harness = "test/integration-test/maintenance/harness.ts";

test("accepts a listed helper, and files that only use the name test", () => {
    write(harness, 'import { afterEach } from "bun:test";\nafterEach(() => {});\n');
    write("src/operator.ts", "export class Operator {\n    test(value: string) {\n        return !!value;\n    }\n}\n");
    write("src/types.ts", 'import type { Page } from "@playwright/test";\nexport type Target = Page;\n');
    write("scripts/template.ts", 'export const text = `import { test } from "bun:test";\ntest("a", () => {});`;\n');
    write("scripts/callback.ts", "export function run(test: (name: string) => void) {\n    test('a');\n}\n");
    expect(runBackend()).toMatchObject({ exitCode: 0, stderr: expect.stringContaining("1 pass") });
}, 30_000);

test.each([
    ["an import of bun:test", 'import { test } from "bun:test";\nconst check = test;\ncheck("a", () => {});\n'],
    [
        "an import of Playwright",
        'import { test as base } from "@playwright/test";\nexport const test = base.extend({});\n',
    ],
    ["a re-export", 'export { test } from "bun:test";\n'],
    [
        "an import of a listed helper",
        'import { test } from "../integration-test/maintenance/harness";\ntest("a", () => {});\n',
    ],
    ["an import of a listed helper by alias", 'import "@/../test/integration-test/maintenance/harness";\n'],
    ["a global test function", 'for (const name of ["a"]) {\n    test(name, () => {});\n}\n'],
    ["a renamed global test function", 'const check = describe;\ncheck("a", () => {});\n'],
])(
    "rejects a file without a test filename that has %s",
    (_name, content) => {
        write("test/backend-test/checks.ts", content);
        const { exitCode, stderr } = runBackend();
        expect(exitCode).toBe(1);
        expect(stderr).toContain("test/backend-test/checks.ts: rename it to *.test.ts");
        expect(stderr).toContain("add it to `helpers` in scripts/test/run-backend.ts");
    },
    30_000
);

test.each([
    ["process.env.CI", "ts", "test.skipIf(!!process.env.CI)('a', () => {});\n"],
    ["a string key", "ts", "test('a', () => {\n    if (Bun.env['CI']) return;\n});\n"],
    [
        "a destructured name",
        "tsx",
        "const { CI: ci } = process.env;\ntest('a', () => {\n    if (ci) return <b />;\n});\n",
    ],
])(
    "rejects a test that uses the CI variable through %s, except in the Docker group",
    (_name, extension, content) => {
        write(`test/backend-test/docker/a.test.${extension}`, content);
        expect(runBackend().exitCode).toBe(0);
        write(`test/backend-test/a.test.${extension}`, content);
        const { exitCode, stderr } = runBackend();
        expect(exitCode).toBe(1);
        expect(stderr).toContain(
            `test/backend-test/a.test.${extension}: do not use the CI variable (any name or exact string "CI" counts).`
        );
    },
    30_000
);

test("accepts a test that has CI only in a text", () => {
    write("test/backend-test/a.test.ts", "// CI runs this\ntest('runs in CI', () => {});\n");
    expect(runBackend()).toMatchObject({ exitCode: 0, stderr: expect.stringContaining("2 pass") });
}, 30_000);

test("rejects a symbolic link to a test and a test outside the test directories", () => {
    fs.symlinkSync("real.test.ts", path.join(root, "test/backend-test/link.test.ts"));
    write("src/lost.test.ts", "");
    const { exitCode, stderr } = runBackend();
    expect(exitCode).toBe(1);
    expect(stderr).toContain("test/backend-test/link.test.ts: replace the symbolic link");
    expect(stderr).toContain("src/lost.test.ts: move it.");
}, 30_000);

/** The head of a test file with a server that prints 250 lines with its name. */
const start = (name: string) => `
    import { afterAll, beforeAll, expect, test } from "bun:test";
    import { launchServer } from "../integration-test/server-process";
    const runServer = () =>
        launchServer({ dataDirectory: "", command: [process.execPath, "server.ts"], env: { NAME: "${name}" } }).exit();
`;

test("shows how the output of a server ended, only for a test file that failed", () => {
    const serverProcess = "test/integration-test/server-process.ts";
    write(serverProcess, fs.readFileSync(path.resolve(scripts, "../..", serverProcess), "utf8"));
    write("server.ts", "for (let line = 1; line <= 250; line++) console.log(`${process.env.NAME} ${line}.`);\n");
    write("test/backend-test/passing.test.ts", `${start("passing")} test("a", async () => void (await runServer()));`);
    write(
        "test/backend-test/failing.test.ts",
        `${start("failing")} beforeAll(runServer); test("a", () => expect(1).toBe(2));`
    );
    write(
        "test/backend-test/setup.test.ts",
        `${start("setup")} beforeAll(async () => { await runServer(); throw new Error(); }); test("a", () => {});`
    );

    const { exitCode, stderr } = runBackend();

    expect(exitCode).toBe(1);
    for (const name of ["failing", "setup"]) {
        expect(stderr).toContain(`Server of test/backend-test/${name}.test.ts, 200 of 250 lines:\n${name} 51.\n`);
        expect(stderr).toContain(`\n${name} 250.\n`);
        expect(stderr).not.toContain(`${name} 50.`);
    }
    expect(stderr).not.toContain("passing 250.");
}, 30_000);
