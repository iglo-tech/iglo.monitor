import path from "node:path";

import baseline from "./baseline.json" with { type: "json" };

/** Removes baseline entries whose finding is gone. It never adds one. */
const root = path.resolve(import.meta.dirname, "../..");
const run = Bun.spawnSync(
    [
        process.execPath,
        "run",
        "--silent",
        "oxlint",
        "--config",
        "oxlint.config.ts",
        "--ignore-path",
        ".gitignore",
        "--format",
        "unix",
        ".",
    ],
    { cwd: root, env: { ...process.env, IGLO_LINT_NO_BASELINE: "1" }, stderr: "inherit" }
);

// A finding reads "file:line:column: message [Error/plugin(rule)]", and a message can span lines.
// ESLint core rules print as eslint(rule) and are configured without the plugin.
const found = new Set(
    Array.from(
        run.stdout.toString().matchAll(/^(\S+?):\d+:\d+: [\s\S]*?\[\w+\/([^\]\n]+)\]$/gm),
        ([, file, code]) => `${code.replace(/^eslint\((.*)\)$/, "$1").replace(/\((.*)\)$/, "/$1")}\n${file}`
    )
);
if (found.size === 0 && run.exitCode !== 0) {
    throw new Error(`oxlint failed without findings (exit code ${run.exitCode})`);
}

const pruned = Object.entries(baseline).flatMap(([rule, entry]) => {
    const files = entry.files.filter((file) => found.has(`${rule}\n${file}`));
    return files.length > 0 ? [[rule, { ...entry, files }]] : [];
});

// Leaves the file alone, formatting included, unless an entry goes away.
if (JSON.stringify(pruned) !== JSON.stringify(Object.entries(baseline))) {
    const file = path.join(root, "scripts/lint/baseline.json");
    await Bun.write(file, `${JSON.stringify(Object.fromEntries(pruned), null, 4)}\n`);
    Bun.spawnSync([process.execPath, "fmt", "--no-script", file], { cwd: root, stderr: "inherit" });
}
