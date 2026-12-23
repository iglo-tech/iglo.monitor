import { lstatSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { parse } from "@vue/compiler-sfc";
import ts from "typescript";
import { parseStrictList } from "./strict-list";

const revertsPath = "scripts/typecheck/revert-allowances.txt";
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

/** Whether a strict list entry, a file or a directory, includes the path. */
function covers(entry: string, path: string): boolean {
    return `${path}/`.startsWith(`${entry}/`);
}

export function regressions(before: Baseline, after: Baseline, strictDirectories: string[]): string[] {
    const problems: string[] = [];
    for (const [file, { errors, nocheck }] of after) {
        const previous = before.get(file);
        const strict = strictDirectories.some((entry) => covers(entry, file));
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
    // Without `env`, a child gets the environment that this process started with. The tests change theirs.
    const result = Bun.spawnSync(["git", ...args], { env: process.env, stdout: "pipe", stderr: "pipe" });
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
    if (tool === "vue-tsc" && !/^Total time:\s*[\d.]+s$/.test(stdout.trimEnd().split("\n").at(-1) ?? "")) {
        throw new Error(
            "vue-tsc output is incomplete (missing final Total time line). Check available scratch space and file limits."
        );
    }
    return { diagnostics, files };
}

export async function runCheck(tool: "bun" | "vue-tsc", args: string[]): Promise<CheckResult> {
    const directory = await mkdtemp(join(tmpdir(), "iglo-typecheck-"));
    try {
        // A Bun child can drop queued pipe writes when it exits after emitting diagnostics.
        const stdout = Bun.file(join(directory, "stdout"));
        const stderr = Bun.file(join(directory, "stderr"));
        const child = Bun.spawn([process.execPath, ...args], { env: process.env, stdout, stderr });
        const status = await child.exited;
        return readCheck(tool, await stdout.text(), await stderr.text(), status, child.signalCode);
    } finally {
        await rm(directory, { recursive: true, force: true });
    }
}

export function readStrictDirectories(contents: string): string[] {
    const directories = parseStrictList(contents);
    for (const directory of directories) {
        const badSpelling = directory.split("/").some((part) => part === "" || part === "." || part === "..");
        const stats = badSpelling ? undefined : lstatSync(directory, { throwIfNoEntry: false });
        if (!stats?.isDirectory() && !stats?.isFile()) {
            throw new Error(
                `${strictDirectoriesPath}: '${directory}' must name an existing repository-relative file or directory without a trailing slash.`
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
        runCheck("bun", [...bunCheck, "tsconfig.json"]),
        runCheck("bun", [...bunCheck, "tsconfig-backend.json"]),
        runCheck("vue-tsc", [
            "node_modules/vue-tsc/bin/vue-tsc.js",
            "--project",
            "tsconfig-vue.json",
            "--strict",
            "--pretty",
            "false",
            "--diagnostics",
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

function committedBaseline(ref: string, skipInvalid = false): Baseline | undefined {
    const result = git(["show", `${ref}:${baselinePath}`]);
    if (result.ok) {
        try {
            return readBaseline(result.stdout);
        } catch (error) {
            if (!skipInvalid) {
                throw error;
            }
        }
    }
}

function sameDebt(a: Debt | undefined, b: Debt | undefined): boolean {
    return a?.errors === b?.errors && a?.nocheck === b?.nocheck;
}

export function inheritedStaleRow(
    saved: Debt | undefined,
    current: Debt | undefined,
    fork: Debt | undefined,
    changed: boolean
): boolean {
    return (
        !changed &&
        !!saved &&
        !!fork &&
        sameDebt(saved, fork) &&
        (current?.errors ?? 0) <= saved.errors &&
        (!current?.nocheck || saved.nocheck)
    );
}

function readReverts(contents: string): Map<string, string> {
    const reverts = new Map<string, string>();
    for (const line of contents.split("\n").filter(Boolean)) {
        const [commit, path, extra] = line.split("\t");
        if (!/^[a-f0-9]{40}$/.test(commit) || !path || extra !== undefined || reverts.has(path)) {
            throw new Error(`${revertsPath}: expected a full commit SHA and one repository path per line: ${line}`);
        }
        reverts.set(path, commit);
    }
    return reverts;
}

/** Whether main itself advanced through this commit. A commit inside a merged branch did not. */
function onMainHistory(commit: string): boolean {
    const history = git(["rev-list", "--first-parent", "refs/remotes/origin/main"]);
    return history.ok && history.stdout.split("\n").includes(commit);
}

function restoredDebt(path: string, commit: string, debt: Debt | undefined): Debt {
    if (!onMainHistory(commit)) {
        throw new Error(
            `${path}: revert allowance must name a commit on the first-parent history of origin/main, such as the merge commit of the reverted pull request (${commit}).`
        );
    }
    const before = committedBaseline(`${commit}^1`)?.get(path);
    const afterBaseline = committedBaseline(commit);
    const after = afterBaseline?.get(path);
    const oldBlob = git(["rev-parse", "--verify", `${commit}^1:${path}`]);
    const currentBlob = git(["hash-object", "--no-filters", "--", path]);
    if (
        !git(["merge-base", "--is-ancestor", commit, "HEAD"]).ok ||
        !before ||
        !afterBaseline ||
        !sameDebt(debt, before) ||
        (before.errors <= (after?.errors ?? 0) && (!before.nocheck || after?.nocheck)) ||
        !lstatSync(path, { throwIfNoEntry: false })?.isFile() ||
        !oldBlob.ok ||
        !currentBlob.ok ||
        oldBlob.stdout !== currentBlob.stdout
    ) {
        throw new Error(
            `${path}: revert allowance requires the exact file and debt from before ${commit}, which must have lowered its debt.`
        );
    }
    return before;
}

/** Raises the ceiling for the allowances that are new since `ref` and hold up, and names their paths. */
function restoreCeiling(ref: string, baseline: Baseline, current: Baseline, allowances: Map<string, string>) {
    const restored: string[] = [];
    if (!allowances.size) {
        return { baseline, restored };
    }
    const previous = git(["show", `${ref}:${revertsPath}`]);
    const existing = readReverts(previous.ok ? previous.stdout : "");
    for (const [path, commit] of allowances) {
        if (existing.get(path) === commit || !git(["merge-base", "--is-ancestor", commit, ref]).ok) {
            continue;
        }
        const debt = restoredDebt(path, commit, current.get(path));
        restored.push(path);
        const limit = baseline.get(path);
        baseline.set(path, {
            errors: Math.max(debt.errors, limit?.errors ?? 0),
            nocheck: debt.nocheck || !!limit?.nocheck,
        });
    }
    return { baseline, restored };
}

/**
 * The strict list also selects the Effect lint rules, so an entry must not be dropped while its path
 * exists, and a file renamed out of an entry must stay listed. Only a validated revert restoration is exempt.
 */
export function removedStrictDirectories(
    before: string,
    current: string[],
    exists: (entry: string) => boolean,
    restored: string[],
    renames: Array<[string, string]>
): string[] {
    const listed = (path: string) => current.some((kept) => covers(kept, path));
    return before
        .split(/\r?\n/)
        .filter(Boolean)
        .flatMap((entry) => {
            if (!listed(entry) && exists(entry)) {
                return restored.some((path) => covers(entry, path))
                    ? []
                    : [`${strictDirectoriesPath}: keep '${entry}', a rewritten path stays strict.`];
            }
            return renames.flatMap(([from, to]) =>
                covers(entry, from) && !listed(to) && !restored.includes(to)
                    ? [`${strictDirectoriesPath}: list '${to}', renamed from the strict '${from}'.`]
                    : []
            );
        });
}

/** Whether the checkout still has the file, or files under the directory. Git leaves empty directories behind. */
function holdsFiles(entry: string): boolean {
    const listed = git(["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", entry]);
    return !!listed.stdout && !!lstatSync(entry, { throwIfNoEntry: false });
}

/** Files renamed between `ref` and the working tree. */
function renamedSince(ref: string): Array<[string, string]> {
    const result = git(["diff", "--name-status", "-z", "--find-renames", "--diff-filter=R", ref, "--"]);
    if (!result.ok) {
        throw new Error(result.stderr);
    }
    const fields = result.stdout.split("\0");
    return Array.from({ length: Math.floor(fields.length / 3) }, (_, index): [string, string] => [
        fields[index * 3 + 1],
        fields[index * 3 + 2],
    ]);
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

export async function main(update: boolean): Promise<void> {
    const file = Bun.file(baselinePath);
    const onMain =
        git(["branch", "--show-current"]).stdout.trim() === "main" || process.env.GITHUB_REF === "refs/heads/main";
    const fork = git(["merge-base", "HEAD", "origin/main"]);
    const forkRef = fork.ok ? fork.stdout.trim() : undefined;
    const mainBefore = process.env.TYPECHECK_MAIN_BEFORE;
    const parentRef = git(["rev-parse", "--verify", "HEAD^1"]);
    const parent = parentRef.ok ? parentRef.stdout.trim() : undefined;
    const forkBaseline = forkRef ? committedBaseline(forkRef, forkRef === parent) : undefined;
    const refs = ["HEAD"];
    if (onMain || !forkBaseline) {
        refs.push("HEAD^1");
    }
    if (forkRef) {
        refs.push(forkRef);
    } else if (!onMain) {
        throw new Error("Cannot find the fork point with origin/main. Fetch origin/main and its history.");
    }
    if (onMain && mainBefore && mainBefore !== "0".repeat(40)) {
        if (!/^[a-f0-9]{40}$/.test(mainBefore) || !git(["cat-file", "-e", `${mainBefore}^{commit}`]).ok) {
            throw new Error(
                `TYPECHECK_MAIN_BEFORE names an unavailable commit (${mainBefore}). Fetch the previous main tip before verifying.`
            );
        }
        refs.push(mainBefore);
    }
    const history = [...new Set(refs)].flatMap((ref) => {
        const baseline = ref === forkRef ? forkBaseline : committedBaseline(ref, ref === "HEAD^1" || ref === parent);
        return baseline ? [{ ref, baseline }] : [];
    });
    if (!history.length) {
        throw new Error(`No valid committed ${baselinePath} found. Fetch the branch history.`);
    }

    const [directories, current, allowances] = await Promise.all([
        Bun.file(strictDirectoriesPath).text().then(readStrictDirectories),
        collect(),
        Bun.file(revertsPath).text().then(readReverts),
    ]);
    const restorations = history.map(({ ref, baseline }) => ({
        ref,
        ...restoreCeiling(ref, new Map(baseline), current, allowances),
    }));
    const ceilings = restorations.map(({ baseline }) => baseline);

    const saved = update ? undefined : await file.text();
    const previous = saved === undefined ? undefined : readBaseline(saved);
    const removed = restorations.flatMap(({ ref, restored }) => {
        const listed = git(["show", `${ref}:${strictDirectoriesPath}`]);
        return listed.ok
            ? removedStrictDirectories(listed.stdout, directories, holdsFiles, restored, renamedSince(ref))
            : [];
    });
    const problems = [...new Set(removed), ...assessBaseline(current, previous, ceilings, directories)];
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

    const before = previous ?? new Map<string, Debt>();
    const changed = [...new Set([...before.keys(), ...current.keys()])].filter(
        (path) => !sameDebt(before.get(path), current.get(path))
    );
    const message = `Refresh ${baselinePath} with '${updateCommand}' and commit it. Changed files:\n${changed.sort().join("\n")}`;
    const diff = forkRef && git(["diff", "--no-renames", "--name-only", "-z", forkRef, "--"]);
    const touched = new Set(diff && diff.ok ? diff.stdout.split("\0") : changed);
    if (
        onMain ||
        (changed.length > 0 &&
            changed.every((path) =>
                inheritedStaleRow(before.get(path), current.get(path), forkBaseline?.get(path), touched.has(path))
            ))
    ) {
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
