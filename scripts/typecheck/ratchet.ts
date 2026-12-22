import { lstat } from "node:fs/promises";
import { relative } from "node:path";
import { parse } from "@vue/compiler-sfc";
import ts from "typescript";

const baselinePath = "scripts/typecheck/baseline.txt";
const allowedJavaScriptPath = "scripts/typecheck/allowed-src-js.txt";
const strictDirectoriesPath = "scripts/typecheck/strict-directories.txt";
const updateCommand = "bun run typecheck:ratchet --update";

interface Debt {
    errors: number;
    nocheck: boolean;
}

type Baseline = Map<string, Debt>;

export function hasNoCheck(source: string): boolean {
    return (ts.getLeadingCommentRanges(source, 0) ?? []).some(({ pos, end }) =>
        /@ts-nocheck/i.test(source.slice(pos, end))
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

interface CheckResult {
    diagnostics: Map<string, string>;
    files: Set<string>;
}

export function readCheck(
    tool: "bun" | "vue-tsc",
    stdout: string,
    stderr: string,
    status: number | null,
    signal: string | null
): CheckResult {
    const diagnostics = new Map<string, string>();
    const files = new Set<string>();
    let sawError = false;
    for (const line of stdout.split("\n")) {
        const error = /^(.*)\((\d+),(\d+)\): error (TS\d+):/.exec(line);
        if (error) {
            sawError = true;
            const [, file, row, column, code] = error;
            if (tool === "bun" ? isTypeScript(file) : file.endsWith(".vue")) {
                diagnostics.set(`${file}:${row}:${column}:${code}`, file);
            }
        } else if (tool === "bun" && line.startsWith("/")) {
            files.add(relative(process.cwd(), line));
        }
        if (/^(?:error TS\d+|[^\s].*\.(?:json|jsonc)\(\d+,\d+\): error)/.test(line)) {
            throw new Error(line);
        }
    }
    const expectedStatus = sawError ? (tool === "bun" ? 1 : 2) : 0;
    if (signal || status !== expectedStatus) {
        throw new Error(`${tool} failed (exit ${status}, signal ${signal}):\n${stdout}${stderr}`);
    }
    return { diagnostics, files };
}

async function check(tool: "bun" | "vue-tsc", args: string[]): Promise<CheckResult> {
    const child = Bun.spawn([process.execPath, ...args], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
    ]);
    return readCheck(tool, stdout, stderr, status, child.signalCode);
}

export async function readStrictDirectories(contents: string): Promise<string[]> {
    const directories = contents.split(/\r?\n/).filter(Boolean);
    for (const directory of directories) {
        const badSpelling =
            directory !== directory.trim() ||
            directory.includes("\\") ||
            directory.split("/").some((part) => part === "" || part === "." || part === "..");
        if (badSpelling || !(await lstat(directory).catch(() => undefined))?.isDirectory()) {
            throw new Error(
                `${strictDirectoriesPath}: '${directory}' must name an existing repository-relative directory without a trailing slash.`
            );
        }
    }
    return directories;
}

export function coverageProblems(files: string[], checked: Set<string>, allowedJavaScript: Set<string>): string[] {
    const problems: string[] = [];
    for (const file of files) {
        if (isTypeScript(file) && !checked.has(file)) {
            problems.push(`${file}: include this TypeScript file in a Bun typecheck project.`);
        }
        if (file.startsWith("src/") && /\.(?:[cm]?js|jsx)$/.test(file) && !allowedJavaScript.has(file)) {
            problems.push(`${file}: use TypeScript for new source files in src/.`);
        }
    }
    return problems;
}

async function collect(): Promise<Baseline> {
    const files = git(["ls-files", "-z", "--cached", "--others", "--exclude-standard"]);
    if (!files.ok) {
        throw new Error(files.stderr);
    }
    const sourceFiles = [...new Set(files.stdout.split("\0"))].filter(
        (file) => isTypeScript(file) || (file.startsWith("src/") && /\.(?:vue|[cm]?js|jsx)$/.test(file))
    );
    const presentFiles = (
        await Promise.all(sourceFiles.map(async (file) => ((await Bun.file(file).exists()) ? file : undefined)))
    ).filter((file) => file !== undefined);
    const ignored = Promise.all(
        presentFiles
            .filter((file) => isTypeScript(file) || (file.startsWith("src/") && file.endsWith(".vue")))
            .map(async (file) => {
                const source = await Bun.file(file).text();
                if (file.endsWith(".vue")) {
                    const { script, scriptSetup } = parse(source, { filename: file }).descriptor;
                    return [script, scriptSetup].some((block) => block && hasNoCheck(block.content)) ? file : undefined;
                }
                return hasNoCheck(source) ? file : undefined;
            })
    );

    const bunCheck = ["check", "--no-script", "--strict", "--no-pretty", "--all", "--listFiles", "--project"];
    const [nocheckFiles, root, backend, vue, allowedJavaScript] = await Promise.all([
        ignored,
        check("bun", [...bunCheck, "tsconfig.json"]),
        check("bun", [...bunCheck, "tsconfig-backend.json"]),
        check("vue-tsc", [
            "node_modules/vue-tsc/bin/vue-tsc.js",
            "--project",
            "tsconfig-vue.json",
            "--strict",
            "--pretty",
            "false",
        ]),
        Bun.file(allowedJavaScriptPath).text(),
    ]);
    const problems = coverageProblems(
        presentFiles,
        new Set([...root.files, ...backend.files]),
        new Set(allowedJavaScript.split(/\r?\n/))
    );
    if (problems.length) {
        throw new Error(problems.sort().join("\n"));
    }
    const baseline: Baseline = new Map();
    for (const file of new Map([...root.diagnostics, ...backend.diagnostics, ...vue.diagnostics]).values()) {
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

function committedBaseline(ref: string): Baseline | undefined {
    const result = git(["show", `${ref}:${baselinePath}`]);
    return result.ok ? readBaseline(result.stdout) : undefined;
}

export function assessBaseline(
    current: Baseline,
    saved: Baseline | undefined,
    ceilings: Baseline[],
    strictDirectories: string[]
): string[] {
    const problems = new Set(saved ? regressions(saved, current, strictDirectories) : []);
    for (const ceiling of ceilings) {
        for (const problem of regressions(ceiling, current, strictDirectories)) {
            problems.add(problem);
        }
        if (saved) {
            for (const problem of regressions(ceiling, saved, [])) {
                problems.add(problem);
            }
        }
    }
    return [...problems].sort();
}

async function main(update: boolean): Promise<void> {
    const file = Bun.file(baselinePath);
    const [directories, current] = await Promise.all([
        Bun.file(strictDirectoriesPath).text().then(readStrictDirectories),
        collect(),
    ]);
    const onMain =
        git(["branch", "--show-current"]).stdout.trim() === "main" || process.env.GITHUB_REF === "refs/heads/main";
    const fork = git(["merge-base", "HEAD", "origin/main"]);
    const mainBefore = process.env.TYPECHECK_MAIN_BEFORE;
    const refs = ["HEAD", "HEAD^1"];
    if (onMain) {
        if (mainBefore && /^[a-f0-9]{40}$/.test(mainBefore) && !/^0+$/.test(mainBefore)) {
            refs.push(mainBefore);
        }
    } else if (fork.ok) {
        refs.push(fork.stdout.trim());
    } else {
        throw new Error("Cannot find the fork point with origin/main. Fetch origin/main and its history.");
    }
    const ceilings = refs.map(committedBaseline).filter((baseline) => baseline !== undefined);
    if (!ceilings.length) {
        throw new Error(`No committed ${baselinePath} found. Fetch the branch history.`);
    }

    const saved = update ? undefined : await file.text();
    const previous = saved === undefined ? undefined : readBaseline(saved);
    const problems = assessBaseline(current, previous, ceilings, directories);
    if (problems.length) {
        throw new Error(problems.join("\n"));
    }

    const next = formatBaseline(current);
    if (update) {
        await Bun.write(file, next);
        console.log(`Updated ${baselinePath}.`);
        return;
    }
    if (saved === next) {
        return;
    }

    const before = previous ?? new Map();
    const changed = [...new Set([...before.keys(), ...current.keys()])].filter(
        (path) =>
            before.get(path)?.errors !== current.get(path)?.errors ||
            before.get(path)?.nocheck !== current.get(path)?.nocheck
    );
    const message = `Refresh ${baselinePath} with '${updateCommand}' and commit it. Changed files:\n${changed.sort().join("\n")}`;
    if (onMain) {
        console.warn(`typecheck ratchet: ${message}`);
    } else {
        throw new Error(message);
    }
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
