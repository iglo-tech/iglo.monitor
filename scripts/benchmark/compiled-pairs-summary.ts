// Summarises compiled-pairs.ts output against its first label.
// Usage: bun scripts/benchmark/compiled-pairs-summary.ts results.ndjson baselineLabel
import { readFileSync } from "node:fs";
import * as Schema from "effect/Schema";

const [file, baseline] = process.argv.slice(2);
const Run = Schema.Record(Schema.String, Schema.Union([Schema.String, Schema.Number]));
const runs = readFileSync(file, "utf8")
    .trim()
    .split("\n")
    .map((line) => Schema.decodeUnknownSync(Run)(JSON.parse(line)))
    .filter((run) => Number(run.round) >= 0);

// Runs are paired by round, so the rounds of a second batch need numbers of their own.
const repeated = runs.find((run, index) =>
    runs.slice(0, index).some((other) => other.label === run.label && other.round === run.round)
);
if (repeated) {
    console.error(`Round ${repeated.round} of ${repeated.label} is there twice. Number the rounds of all batches on.`);
    process.exit(1);
}

function quantile(values: Array<number>, fraction: number) {
    const sorted = [...values].sort((a, b) => a - b);
    const position = (sorted.length - 1) * fraction;
    const low = sorted[Math.floor(position)];
    return low + (sorted[Math.ceil(position)] - low) * (position - Math.floor(position));
}

// A seeded generator, so the same file always gives the same interval.
let seed = 1;
function random() {
    seed = (seed * 48_271) % 2_147_483_647;
    return seed / 2_147_483_647;
}

/** 95% bootstrap interval of the median paired difference. */
function interval(differences: Array<number>) {
    const medians = Array.from({ length: 5000 }, () =>
        quantile(
            differences.map(() => differences[Math.floor(random() * differences.length)]),
            0.5
        )
    );
    return [quantile(medians, 0.025), quantile(medians, 0.975)];
}

const labels = [...new Set(runs.map((run) => String(run.label)))].sort((a, b) =>
    a === baseline ? -1 : b === baseline ? 1 : a.localeCompare(b)
);
const metrics = Object.keys(runs[0]).filter((key) => !["mode", "round", "label"].includes(key));
const format = (value: number) => value.toFixed(Math.abs(value) < 100 ? 2 : 0);

console.log("| Metric | Variant | Median | Median paired difference | 95% interval | Higher than baseline |");
console.log("| --- | --- | ---: | ---: | ---: | ---: |");
for (const metric of metrics) {
    for (const label of labels) {
        const values = runs.filter((run) => run.label === label).map((run) => Number(run[metric]));
        const cells = [metric, label, format(quantile(values, 0.5))];
        if (label !== baseline) {
            const differences = runs
                .filter((run) => run.label === label)
                .map((run) => {
                    const pair = runs.find((other) => other.label === baseline && other.round === run.round);
                    return Number(run[metric]) - Number(pair?.[metric]);
                });
            const [low, high] = interval(differences);
            const higher = differences.filter((difference) => difference > 0).length;
            cells.push(
                format(quantile(differences, 0.5)),
                `${format(low)} to ${format(high)}`,
                `${higher}/${differences.length}`
            );
        } else {
            cells.push("", "", "");
        }
        console.log(`| ${cells.join(" | ")} |`);
    }
}
