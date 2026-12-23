// Reports Effect mistakes that a typechecker accepts, such as an effect that is created but never run.
// `bun check` does not load tsconfig plugins, so this runs the language service's own command.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const project = path.join(root, "out/tsconfig-effect.json");

function gitFiles(...args: Array<string>) {
    const result = Bun.spawnSync(["git", ...args], { cwd: root });
    const files = result.stdout.toString().split("\n").filter(Boolean);
    if (files.length === 0) {
        throw new Error(`git ${args[0]} found no files to check. ${result.stderr.toString()}`);
    }
    return files;
}

// All of src/server, because code that calls a service often does not import Effect. About 0.1 s per file.
const files = [
    ...new Set([
        ...gitFiles("ls-files", "--cached", "--others", "--exclude-standard", "--", "src/server/*.ts"),
        ...gitFiles("grep", "--untracked", "-lE", 'from "(effect|@effect/[^"]+)[/"]', "--", "*.ts"),
    ]),
].filter((file) => existsSync(path.join(root, file)));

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
