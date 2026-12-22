import { parse } from "@vue/compiler-sfc";
import ts from "typescript";

const baselinePath = "scripts/typecheck/baseline.txt";
const strictDirectoriesPath = "scripts/typecheck/strict-directories.txt";
const updateCommand = "bun run typecheck:ratchet --update";

interface Debt {
    errors: number;
    nocheck: boolean;
}

type Baseline = Map<string, Debt>;

export function hasNoCheck(source: string): boolean {
    return (ts.getLeadingCommentRanges(source, 0) ?? []).some(({ pos, end }) =>
        /^\/\/\/?\s*@ts-nocheck(?=\s|:|$)/i.test(source.slice(pos, end))
    );
}

export function readBaseline(contents: string): Baseline {
    const baseline: Baseline = new Map();
    for (const line of contents.split("\n").filter(Boolean)) {
        const [file, count, marker, extra] = line.split("\t");
        const errors = Number(count);
        if (
            !file ||
            !/^\d+$/.test(count ?? "") ||
            !Number.isSafeInteger(errors) ||
            (marker !== undefined && marker !== "nocheck") ||
            extra !== undefined ||
            baseline.has(file)
        ) {
            throw new Error(`Invalid typecheck baseline entry: ${line}`);
        }
        baseline.set(file, { errors, nocheck: marker === "nocheck" });
    }
    return baseline;
}

export function formatBaseline(baseline: Baseline): string {
    return [...baseline]
        .map(([file, { errors, nocheck }]) => `${file}\t${errors}${nocheck ? "\tnocheck" : ""}\n`)
        .sort()
        .join("");
}

export function regressions(before: Baseline, after: Baseline, strictDirectories: string[]): string[] {
    const problems: string[] = [];
    for (const [file, { errors, nocheck }] of after) {
        const previous = before.get(file);
        const strict = strictDirectories.some((directory) => file.startsWith(`${directory}/`));
        if (nocheck && (strict || !previous?.nocheck)) {
            problems.push(`${file}: remove the @ts-nocheck directive.`);
        }
        const limit = previous?.errors ?? 0;
        const uncovered = previous?.nocheck && !nocheck;
        if (errors > 0 && (strict || (!uncovered && errors > limit))) {
            problems.push(`${file}: fix strict type errors (${errors} found, ${strict ? 0 : limit} allowed).`);
        }
    }
    return problems;
}

function git(args: string[]) {
    const result = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" });
    return { ok: result.exitCode === 0, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function isTypeScript(file: string): boolean {
    return /\.(?:[cm]?ts|tsx)$/.test(file);
}

async function check(args: string[], includes: (file: string) => boolean): Promise<Map<string, string>> {
    const child = Bun.spawn([process.execPath, ...args], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
    ]);
    const diagnostics = new Map<string, string>();
    let sawError = false;
    for (const line of stdout.split("\n")) {
        const error = /^(.*)\((\d+),(\d+)\): error (TS\d+):/.exec(line);
        if (error) {
            sawError = true;
            const [, file, row, column, code] = error;
            if (includes(file)) {
                diagnostics.set(`${file}:${row}:${column}:${code}`, file);
            }
        }
        if (/^(?:error TS\d+|[^\s].*\.(?:json|jsonc)\(\d+,\d+\): error)/.test(line)) {
            throw new Error(line);
        }
    }
    if ((status !== 0 && !sawError) || (status !== 0 && status !== 1 && status !== 2)) {
        throw new Error(`${args.join(" ")} failed (exit ${status}):\n${stdout}${stderr}`);
    }
    return diagnostics;
}

async function collect(): Promise<Baseline> {
    const files = git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
    if (!files.ok) {
        throw new Error(files.stderr);
    }
    const sourceFiles = [...new Set(files.stdout.split("\0"))].filter(
        (file) => isTypeScript(file) || (file.startsWith("src/") && file.endsWith(".vue"))
    );
    const ignored = Promise.all(
        sourceFiles.map(async (file) => {
            const input = Bun.file(file);
            if (!(await input.exists())) {
                return undefined;
            }
            const source = await input.text();
            if (file.endsWith(".vue")) {
                const { script, scriptSetup } = parse(source, { filename: file }).descriptor;
                return [script, scriptSetup].some((block) => block && hasNoCheck(block.content)) ? file : undefined;
            }
            return hasNoCheck(source) ? file : undefined;
        })
    );

    const bunCheck = ["check", "--no-script", "--strict", "--no-pretty", "--all", "--project"];
    const [nocheckFiles, root, backend, vue] = await Promise.all([
        ignored,
        check([...bunCheck, "tsconfig.json"], isTypeScript),
        check([...bunCheck, "tsconfig-backend.json"], isTypeScript),
        check(
            ["node_modules/vue-tsc/bin/vue-tsc.js", "--project", "tsconfig-vue.json", "--strict", "--pretty", "false"],
            (file) => file.endsWith(".vue")
        ),
    ]);
    const baseline: Baseline = new Map();
    for (const file of new Map([...root, ...backend, ...vue]).values()) {
        const debt = baseline.get(file) ?? { errors: 0, nocheck: false };
        debt.errors++;
        baseline.set(file, debt);
    }
    for (const file of nocheckFiles) {
        if (file) {
            baseline.set(file, { errors: baseline.get(file)?.errors ?? 0, nocheck: true });
        }
    }
    return baseline;
}

async function main(update: boolean): Promise<void> {
    const file = Bun.file(baselinePath);
    const [saved, directories, current] = await Promise.all([
        file.text(),
        Bun.file(strictDirectoriesPath).text(),
        collect(),
    ]);
    const strictDirectories = directories
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean);
    const previous = readBaseline(saved);
    const problems = new Set(regressions(previous, current, strictDirectories));
    for (const ref of ["HEAD", "origin/main"]) {
        const committed = git(["show", `${ref}:${baselinePath}`]);
        if (committed.ok) {
            for (const problem of regressions(readBaseline(committed.stdout), current, strictDirectories)) {
                problems.add(problem);
            }
        }
    }
    if (problems.size) {
        throw new Error([...problems].sort().join("\n"));
    }

    const next = formatBaseline(current);
    if (saved === next) {
        return;
    }
    if (update) {
        await Bun.write(file, next);
        console.log(`Updated ${baselinePath}.`);
        return;
    }

    const changed = [...new Set([...previous.keys(), ...current.keys()])].filter(
        (path) =>
            previous.get(path)?.errors !== current.get(path)?.errors ||
            previous.get(path)?.nocheck !== current.get(path)?.nocheck
    );
    throw new Error(
        `Refresh ${baselinePath} with '${updateCommand}' and commit it. Changed files:\n${changed.sort().join("\n")}`
    );
}

if (import.meta.main) {
    const args = Bun.argv.slice(2);
    if (args.length > 1 || (args.length === 1 && args[0] !== "--update")) {
        console.error(`Usage: bun run typecheck:ratchet [--update]`);
        process.exitCode = 1;
    } else {
        try {
            await main(args[0] === "--update");
        } catch (error) {
            console.error(`typecheck ratchet: ${error instanceof Error ? error.message : String(error)}`);
            process.exitCode = 1;
        }
    }
}
