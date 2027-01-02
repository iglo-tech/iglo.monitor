/** Seeds violations of the guardrail rules and runs the repository's own lint configuration on them. */
import { afterAll, beforeAll, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import manifest from "../../package.json" with { type: "json" };

const repository = path.resolve(import.meta.dirname, "../..");
const RELATIVE = "iglo(no-relative-src-import)";
const REEXPORT = "iglo(no-reexport)";
const GLOBAL = "iglo(no-global-state)";
const ASYNC = "iglo(no-raw-async)";
const THROW = "iglo(no-throw)";
const ENV = "iglo(no-process-env)";
const IMPORT = "eslint(no-restricted-imports)";

/** Path, source, and the guardrail findings the source must produce. */
const fixtures: Array<[string, string, Array<string>]> = [
    // Relative imports, in every spelling of a module specifier.
    ["src/a/static.ts", 'import { b } from "./b";\nexport const a = [b];\n', [RELATIVE]],
    ["test/into-src.test.ts", 'import { b } from "../src/a/b";\nexport const a = [b];\n', [RELATIVE]],
    ["src/a/dynamic.ts", 'export const load = () => import("./b");\n', [RELATIVE]],
    ["src/a/template.ts", "export const load = (name: string) => import(`./${name}`);\n", [RELATIVE]],
    ["src/a/concatenated.ts", 'export const load = (name: string) => import("./" + name);\n', [RELATIVE]],
    ["src/a/require.ts", 'export const load = () => require("../a/b");\n', [RELATIVE]],
    ["src/a/resolve.ts", 'export const where = () => import.meta.resolve("./b");\n', [RELATIVE]],
    ["src/a/type.ts", 'export type B = import("./b").B;\n', [RELATIVE]],
    ["src/a/component.vue", '<script lang="ts">\nimport "./b";\nexport default {};\n</script>\n', [RELATIVE]],
    [
        "src/a/far-json.ts",
        'import data from "../data.json" with { type: "json" };\nexport const a = [data];\n',
        [RELATIVE],
    ],
    ["src/a/near-json.ts", 'import data from "./data.json" with { type: "json" };\nexport const a = [data];\n', []],
    ["test/beside.test.ts", 'import { b } from "./harness";\nexport const a = [b];\n', []],
    ["src/a/alias.ts", 'import { b } from "@/a/b";\nexport const a = [b];\n', []],

    // Barrel and re-export files, direct and through an import.
    ["src/barrel/star.ts", 'export * from "@/a/b";\n', [REEXPORT]],
    ["src/barrel/namespace.ts", 'export * as b from "@/a/b";\n', [REEXPORT]],
    ["src/barrel/named.ts", 'export { b } from "@/a/b";\n', [REEXPORT]],
    ["src/barrel/types.ts", 'export type { B } from "@/a/b";\n', [REEXPORT]],
    ["src/barrel/indirect.ts", 'import { b } from "@/a/b";\nexport { b };\n', [REEXPORT]],
    ["src/barrel/default.ts", 'import { b } from "@/a/b";\nexport default b;\n', [REEXPORT]],
    ["src/barrel/alias.ts", 'import { b } from "@/a/b";\nexport const c = b;\n', [REEXPORT]],
    ["src/barrel/type-alias.ts", 'import type { B } from "@/a/b";\nexport type C = B;\n', [REEXPORT]],
    ["src/barrel/namespace-type.ts", 'import type * as b from "@/a/b";\nexport type C = b.B;\n', [REEXPORT]],
    [
        "src/barrel/own-type.ts",
        'import type { B } from "@/a/b";\nexport type C = B<string>;\nexport type D = { b: B };\n',
        [],
    ],
    ["src/barrel/own.ts", 'import { b } from "@/a/b";\nconst c = b + 1;\nexport { c };\n', []],

    // Process-global state in backend code.
    ["src/server/let.ts", "let count = 0;\nexport const next = () => count++;\n", [GLOBAL]],
    ["src/server/block.ts", "if (Math.random()) {\n    var seen = 1;\n}\nexport {};\n", [GLOBAL]],
    ["src/server/singleton.ts", "class Store {}\nexport const store = new Store();\n", [GLOBAL]],
    ["src/server/default.ts", "class Store {}\nexport default new Store();\n", [GLOBAL]],
    ["src/server/cache.ts", "export const cache = new Map<string, string>();\n", [GLOBAL]],
    ["src/server/list.ts", "export const list: Array<string> = [];\n", [GLOBAL]],
    ["src/server/static.ts", "export class A {\n    static count = 0;\n}\n", [GLOBAL]],
    ["src/server/static-cache.ts", "export class A {\n    static readonly seen = new Set<string>();\n}\n", [GLOBAL]],
    ["src/server/global.ts", "declare global {\n    var seen: boolean;\n}\nglobalThis.seen = true;\n", [GLOBAL]],
    [
        "src/server/constants.ts",
        'export const names = new Set(["a"]);\nexport const decoder = new TextDecoder();\nexport class A {\n    static readonly limit = 1;\n}\n',
        [],
    ],
    ["src/server/holder.ts", "export const state = { cache: new Map<string, string>() };\n", [GLOBAL]],
    ["src/server/nested.ts", "export const state = { seen: { list: [] } };\n", [GLOBAL]],
    ["src/server/table.ts", 'export const table = { names: new Set(["a"]), list: ["a"] };\n', []],
    [
        "src/server/readonly.ts",
        [
            "export const none: ReadonlySet<string> = new Set();",
            "export const map: ReadonlyMap<string, string> = new Map();",
            "export const list: readonly string[] = [];",
            "export const array: ReadonlyArray<string> = [];",
            "export const record: Readonly<Record<string, string>> = {};",
            "export class A {\n    static readonly none: ReadonlySet<string> = new Set();\n}\n",
        ].join("\n"),
        [],
    ],
    [
        "src/server/frozen.ts",
        [
            "export const none = [] as const;",
            "export const options = { headers: {} } as const;",
            "export const checked = [] as const satisfies ReadonlyArray<string>;",
            "export const deep = { a: { b: [], c: {} } } as const;",
            "export const rows = [[], { d: [] }] as const;",
            'export const names = { list: new Set(["a"]) } as const;',
            "export class A {\n    static readonly none = [] as const;\n}\n",
        ].join("\n"),
        [],
    ],
    ["src/server/held.ts", "export const state = { cache: new Map<string, string>() } as const;\n", [GLOBAL]],
    ["src/server/held-deep.ts", "export const state = { a: { b: [new Set<string>()] } } as const;\n", [GLOBAL]],
    ["src/server/held-list.ts", "export const stores = [new Map<string, string>()] as const;\n", [GLOBAL]],
    [
        "src/server/held-checked.ts",
        "class Store {}\nexport const state = { store: new Store() } as const satisfies object;\n",
        [GLOBAL],
    ],
    [
        "src/server/held-inner.ts",
        "export const state = { cache: new Map<string, string>() satisfies object } as const;\n",
        [GLOBAL],
    ],
    [
        "src/server/held-static.ts",
        "export class A {\n    static readonly state = { seen: new Set<string>() } as const;\n}\n",
        [GLOBAL],
    ],
    [
        "src/server/typed-held.ts",
        "export const state: Readonly<{ cache: Map<string, string> }> = { cache: new Map() };\n",
        [GLOBAL],
    ],
    ["src/server/typed-list.ts", "export const stores: readonly Set<string>[] = [new Set()];\n", [GLOBAL]],
    ["src/server/typed-array.ts", "export const stores: ReadonlyArray<Set<string>> = [new Set<string>()];\n", [GLOBAL]],
    [
        "src/server/typed-static.ts",
        "export class A {\n    static readonly state: Readonly<{ seen: Set<string> }> = { seen: new Set() };\n}\n",
        [GLOBAL],
    ],
    [
        "src/server/typed-literals.ts",
        'export const state: Readonly<{ list: string[]; names: Set<string> }> = { list: [], names: new Set(["a"]) };\n',
        [],
    ],
    ["src/server/cast.ts", "export const list = [] as Array<string>;\n", [GLOBAL]],
    ["src/server/shallow.ts", "export const map: Readonly<Map<string, string>> = new Map();\n", [GLOBAL]],
    ["src/server/local.ts", "export function count() {\n    let total = 0;\n    return total++;\n}\n", []],
    ["src/composables/state.ts", "let count = 0;\nexport const next = () => count++;\n", []],

    // Rewritten directories, listed in strict-directories.txt.
    ["src/server/done/async.ts", "export async function load() {\n    await Promise.resolve();\n}\n", [ASYNC, ASYNC]],
    ["src/server/done/promise.ts", "export const wait = () => new Promise<void>((done) => done());\n", [ASYNC]],
    ["src/server/done/then.ts", "export const run = (p: Promise<number>) => p.then((n) => n);\n", [ASYNC]],
    [
        "src/server/done/boundary.ts",
        'import * as Effect from "effect/Effect";\nexport const a = (f: () => Promise<number>) => Effect.tryPromise({ try: async () => f(), catch: String });\nexport const b = (f: () => Promise<number>) => Effect.promise(async () => f());\n',
        [],
    ],
    [
        "src/server/done/inside.ts",
        [
            'import * as Effect from "effect/Effect";',
            "export const chain = (url: string) =>",
            "    Effect.tryPromise({ try: (signal) => fetch(url, { signal }).then((r) => r.json()), catch: String });",
            "export const all = (p: Array<Promise<number>>) => Effect.tryPromise(() => Promise.all(p));",
            "export const nested = (p: Array<number>) =>",
            "    Effect.tryPromise({ try: async () => Promise.all(p.map(async (n) => n)), catch: String });",
            "export const made = Effect.promise(() => new Promise<void>((done) => done()));",
            "export const rollback = (run: () => void) =>",
            '    Effect.try({ try: () => { run(); throw new Error("rollback"); }, catch: String });',
            "export const rejected = Effect.tryPromise(async () => {",
            '    throw new Error("no");',
            "});",
        ].join("\n"),
        [],
    ],
    [
        "src/server/done/outside.ts",
        [
            'import * as Effect from "effect/Effect";',
            "export const caught = Effect.tryPromise({ try: () => fetch('a'), catch: async (e) => e });",
            "export const sync = Effect.sync(() => {",
            '    throw new Error("no");',
            "});",
            "export const later = (p: Promise<number>) => Effect.try(() => p.then((n) => n));",
        ].join("\n"),
        [ASYNC, THROW, ASYNC],
    ],
    // A listed file, next to legacy code.
    ["src/server/flat.ts", "export async function load() {}\n", [ASYNC]],
    // An example that users copy.
    ["src/server/assets/push-examples/script/index.ts", "export async function push() {}\n", []],
    ["src/server/assets/other.ts", "export async function load() {}\n", [ASYNC]],
    ["src/server/done/throw.ts", 'export function fail() {\n    throw new Error("no");\n}\n', [THROW]],
    ["src/server/done/env.ts", "export const a = () => process.env.A;\n", [ENV]],
    ["src/server/done/bun-env.ts", 'export const a = () => Bun["env"].A;\n', [ENV]],
    ["src/server/done/meta-env.ts", "export const a = () => import.meta.env.A;\n", [ENV]],
    [
        "src/server/done/destructured.ts",
        "export const a = () => {\n    const { env } = process;\n    return env;\n};\n",
        [ENV],
    ],
    ["src/server/done/imported.ts", 'import { env } from "node:process";\nexport const a = () => env.A;\n', [ENV]],
    ["src/server/legacy.ts", "export async function load() {\n    throw new Error(process.env.A);\n}\n", []],
    // The text of an error of a notification provider.
    [
        "src/server/notifications/providers/own-error.ts",
        'import { DeliveryError } from "@/server/notification-error";\nexport const fail = (text: string) => new DeliveryError(text);\n',
        [IMPORT],
    ],
    [
        "src/server/notifications/providers/tagged-error.ts",
        'import { DeliveryFailed } from "@/server/notifications/delivery-failed";\nexport const fail = (message: string) => new DeliveryFailed({ message });\n',
        [IMPORT],
    ],
    [
        "src/server/notifications/providers/root.ts",
        'import { Effect } from "effect";\nexport const a = [Effect];\n',
        [IMPORT],
    ],
    [
        "src/server/notifications/providers/helper.ts",
        'import { failWith } from "@/server/notifications/delivery-failed";\nexport const fail = () => failWith("no credit");\n',
        [],
    ],
    // The Vue frontend does not use Effect, even once its directory is strict.
    ["src/pages/strict.ts", "export async function load() {\n    throw new Error(process.env.A);\n}\n", []],
];

let root = "";
let output = "";

function copy(file: string) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.copyFileSync(path.join(repository, file), path.join(root, file));
}

function write(file: string, content: string) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
}

async function lint(strictDirectories: string) {
    write("scripts/typecheck/strict-directories.txt", strictDirectories);
    const child = Bun.spawn([process.execPath, "run", "--silent", "lint:js", "--format", "unix"], {
        cwd: root,
        stderr: "pipe",
    });
    const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
    await child.exited;
    return stdout + stderr;
}

function findings(report: string, file: string): Array<string> {
    return report
        .split("\n")
        .filter((line) => line.startsWith(`${file}:`))
        .flatMap((line) =>
            Array.from(line.matchAll(/iglo\([\w-]+\)|eslint\(no-restricted-imports\)/g), (match) => match[0])
        );
}

beforeAll(async () => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "lint-guardrails-")));
    copy("oxlint.config.ts");
    copy("scripts/lint/guardrails.ts");
    copy("scripts/typecheck/strict-list.ts");
    write("scripts/lint/baseline.json", "{}");
    // bunfig.toml makes `bun run` start oxlint and its type-aware backend with Bun.
    copy("bunfig.toml");
    write("package.json", JSON.stringify({ type: "module", scripts: { "lint:js": manifest.scripts["lint:js"] } }));
    write(".gitignore", "");
    write("tsconfig.json", '{ "compilerOptions": { "paths": { "@/*": ["./src/*"] } }, "include": ["src", "test"] }');
    fs.symlinkSync(path.join(repository, "node_modules"), path.join(root, "node_modules"));
    for (const [file, source] of fixtures) {
        write(file, source);
    }
    output = await lint("src/server/assets\nsrc/server/done\nsrc/server/flat.ts\nsrc/pages\n");
}, 60_000);

afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
});

test.each(fixtures)("%s", (file, _source, expected) => {
    expect(findings(output, file)).toEqual(expected);
});

test("a strict directory above the backend covers all of it", async () => {
    const report = await lint("src\n");
    expect(findings(report, "src/server/legacy.ts").sort((a, b) => a.localeCompare(b))).toEqual([ENV, ASYNC, THROW]);
    expect(findings(report, "src/pages/strict.ts")).toEqual([]);
}, 60_000);

test("a strict list entry that a glob would read differently is rejected", async () => {
    for (const entry of ["src/server/done/[id].ts", "src/server/done/#test.ts", "src/server/{a,b}", "src/*"]) {
        expect(await lint(`${entry}\n`)).toContain(`'${entry}' may use only letters, digits`);
    }
}, 60_000);
