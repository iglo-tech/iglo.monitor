import fs from "node:fs";
import * as Schema from "effect/Schema";

/** Each shard has its own server, so this project runs in every shard. */
const setupProject = "run-once setup";

const Spec = Schema.Struct({
    title: Schema.String,
    file: Schema.String,
    line: Schema.Number,
    column: Schema.Number,
    tests: Schema.Array(
        Schema.Struct({
            projectName: Schema.String,
            expectedStatus: Schema.String,
            results: Schema.Array(Schema.Struct({ status: Schema.String })),
        })
    ),
});
interface Suite {
    readonly title: string;
    readonly specs: ReadonlyArray<typeof Spec.Type>;
    readonly suites?: ReadonlyArray<Suite>;
}
const Suite = Schema.Struct({
    title: Schema.String,
    specs: Schema.Array(Spec),
    suites: Schema.optionalKey(Schema.Array(Schema.suspend((): Schema.Codec<Suite> => Suite))),
});
const decodeReport = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Struct({ suites: Schema.Array(Suite) })));

const collect = (suite: Suite, titles: Array<string>): Array<{ spec: typeof Spec.Type; titles: Array<string> }> => [
    ...suite.specs.map((spec) => ({ spec, titles: [...titles, spec.title] })),
    ...(suite.suites ?? []).flatMap((child) => collect(child, [...titles, child.title])),
];

function readTests(reportFile: string) {
    const report = decodeReport(fs.readFileSync(reportFile, "utf8"));
    return report.suites.flatMap((file) =>
        collect(file, []).flatMap(({ spec, titles }) => {
            const place = `${spec.file}:${spec.line}:${spec.column}`;
            // A helper can declare the same test for more than one file.
            const from = file.title === spec.file ? place : `${file.title} › ${place}`;
            return spec.tests.map(({ projectName, expectedStatus, results }) => ({
                project: projectName,
                listed: [`[${projectName}]`, spec.file, ...titles].join(" › "),
                name: [`[${projectName}]`, from, ...titles].join(" › "),
                alwaysSkipped: expectedStatus === "skipped",
                passed: results.some(({ status }) => status !== "skipped" && status === expectedStatus),
            }));
        })
    );
}

/** Writes for each shard which tests it leaves out: those of the others. A test in no list then runs in every shard. */
function split(listFile: string, shards: number, output: string) {
    const tests = readTests(listFile).filter(({ project }) => project !== setupProject);
    if (tests.length === 0) {
        console.error("verify: Playwright lists no browser tests");
        process.exit(1);
    }
    const serial = [...new Bun.Glob("test/e2e/**/*.{ts,js}").scanSync()].filter((file) =>
        /\.serial\b|\bmode\b["']?\s*:\s*["'`]serial/.test(fs.readFileSync(file, "utf8"))
    );
    if (serial.length > 0) {
        console.error(`verify: serial browser tests cannot be split over the shards: ${serial.join(", ")}`);
        process.exit(1);
    }
    // Playwright cannot tell tests with the same entry apart, so they stay in one shard.
    const entries = [...new Set(tests.map(({ listed }) => listed))];
    for (let shard = 1; shard <= shards; shard++) {
        const others = entries.filter((_, index) => (index % shards) + 1 !== shard);
        fs.writeFileSync(`${output}-${shard}`, others.map((entry) => `${entry}\n`).join(""));
    }
}

/** Compares what passed in all shards with the list. */
function check(listFile: string, reportFiles: Array<string>) {
    const missing = new Map<string, number>();
    const count = (name: string, change: number) => missing.set(name, (missing.get(name) ?? 0) + change);
    const listed = readTests(listFile);
    for (const { name, project } of listed) {
        count(name, project === setupProject ? reportFiles.length : 1);
    }
    // Only a test that the list already says is skipped may do without a result that it expects.
    const skipped = new Set(listed.filter(({ alwaysSkipped }) => alwaysSkipped).map(({ name }) => name));
    for (const { name, passed } of reportFiles.flatMap(readTests)) {
        count(name, passed || skipped.has(name) ? -1 : 0);
    }
    const wrong = [...missing].filter(([, times]) => times !== 0);
    for (const [name, times] of wrong) {
        console.error(
            `verify: browser test passed ${Math.abs(times)} times too ${times > 0 ? "few" : "often"}: ${name}`
        );
    }
    process.exit(wrong.length === 0 && listed.length > 0 ? 0 : 1);
}

const [command, listFile = "", ...rest] = process.argv.slice(2);
if (command === "split") {
    const [shards, output = ""] = rest;
    split(listFile, Number(shards), output);
} else {
    check(listFile, rest);
}
