// Reports Effect mistakes that a typechecker accepts, such as an effect that is created but never run.
// `bun check` does not load tsconfig plugins, so this runs the language service's own command. It costs
// about 0.2 s of CPU per file, so it reads only the files that import Effect.
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const project = path.join(root, "out/tsconfig-effect.json");

const found = Bun.spawnSync(
    [
        "git",
        "grep",
        "--untracked",
        "-lE",
        'from "(effect|@effect/[^"]+)[/"]',
        "--",
        "src/*.ts",
        "test/*.ts",
        "scripts/*.ts",
    ],
    { cwd: root }
);
const files = found.stdout.toString().split("\n").filter(Boolean);
if (files.length === 0) {
    throw new Error(`No file imports Effect. ${found.stderr.toString()}`);
}

mkdirSync(path.dirname(project), { recursive: true });
writeFileSync(
    project,
    JSON.stringify({ extends: "../tsconfig.json", include: [], files: files.map((file) => `../${file}`) })
);

const command = ["x", "effect-language-service", "diagnostics", "--project", project, "--lspconfig", "{}", "--strict"];
const result = Bun.spawnSync([process.execPath, ...command], { cwd: root, stdout: "pipe", stderr: "inherit" });
const output = result.stdout.toString();
console.log(output.trim());
// The command succeeds without checking anything when it does not recognise the project.
if (!output.includes(`Checked ${files.length} files out of ${files.length} files`)) {
    throw new Error(`Expected ${files.length} files to be checked.`);
}
process.exit(result.exitCode);
