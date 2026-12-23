/**
 * Keeps lint suppressions honest. The baseline may not gain an entry that main lacks, every entry
 * needs a reason, and so does every inline disable comment. Run from the repository root.
 */
import path from "node:path";
import { parse } from "@vue/compiler-sfc";
import ts from "typescript";

const BASELINE = "scripts/lint/baseline.json";
// oxlint honours a comment only when its text starts with the directive.
const DIRECTIVE = /^(?:eslint|oxlint)-disable/;
const REASON = /\s--\s+\S/;

/** Runs Git in the repository to check. */
function gitIn(root: string) {
    return (...args: Array<string>) => {
        const result = Bun.spawnSync(["git", ...args], { cwd: root, stdout: "pipe", stderr: "pipe" });
        return { ok: result.exitCode === 0, stdout: result.stdout.toString() };
    };
}

type Git = ReturnType<typeof gitIn>;

function rules(json: string) {
    const baseline: unknown = JSON.parse(json);
    if (typeof baseline !== "object" || baseline === null) {
        throw new Error(`${BASELINE} is not an object`);
    }
    return Object.entries<unknown>({ ...baseline });
}

function exemptions(json: string) {
    return new Set(
        rules(json).flatMap(([rule, entry]) =>
            typeof entry === "object" && entry !== null && "files" in entry && Array.isArray(entry.files)
                ? entry.files.map((file) => `${rule} in ${String(file)}`)
                : []
        )
    );
}

function unexplainedEntries(json: string) {
    return rules(json).flatMap(([rule, entry]) =>
        typeof entry === "object" &&
        entry !== null &&
        "reason" in entry &&
        typeof entry.reason === "string" &&
        entry.reason.trim() !== ""
            ? []
            : [`${BASELINE}: ${rule} needs a reason.`]
    );
}

/** The commits whose baseline the current one must not exceed, chosen as the typecheck ratchet does. */
function ceilingCommits(git: Git, env: NodeJS.ProcessEnv) {
    const fork = git("merge-base", "HEAD", "origin/main");
    if (!fork.ok) {
        return {
            commits: [],
            errors: ["Cannot find the fork point with origin/main. Fetch origin/main and its history."],
        };
    }
    const commits = [fork.stdout.trim()];
    const errors: Array<string> = [];
    const onMain = git("branch", "--show-current").stdout.trim() === "main" || env.GITHUB_REF === "refs/heads/main";
    // On main the fork point is HEAD itself, so earlier commits are the ceilings.
    if (onMain || commits[0] === git("rev-parse", "HEAD").stdout.trim()) {
        if (git("rev-parse", "--verify", "HEAD^1").ok) {
            commits.push("HEAD^1");
        } else if (/^parent /m.test(git("cat-file", "commit", "HEAD").stdout)) {
            errors.push("The parent of HEAD is missing. Fetch the history before verifying.");
        }
    }
    const before = env.TYPECHECK_MAIN_BEFORE;
    if (onMain && before && before !== "0".repeat(40)) {
        if (git("cat-file", "-e", `${before}^{commit}`).ok) {
            commits.push(before);
        } else {
            errors.push(`TYPECHECK_MAIN_BEFORE names an unavailable commit (${before}). Fetch the previous main tip.`);
        }
    }
    return { commits, errors };
}

async function baselineFindings(root: string, git: Git, env: NodeJS.ProcessEnv) {
    const file = Bun.file(path.join(root, BASELINE));
    const json = (await file.exists()) ? await file.text() : "{}";
    const { commits, errors } = ceilingCommits(git, env);
    const current = [...exemptions(json)];
    const added = commits.flatMap((commit) => {
        const listed = git("ls-tree", "--name-only", commit, "--", BASELINE);
        // A commit from before the baseline existed sets no ceiling.
        if (listed.ok && listed.stdout === "") {
            return [];
        }
        const shown = git("show", `${commit}:${BASELINE}`);
        if (!shown.ok) {
            errors.push(`Cannot read ${BASELINE} at ${commit}. Fetch the history before verifying.`);
            return [];
        }
        const ceiling = exemptions(shown.stdout);
        return current.filter((entry) => !ceiling.has(entry));
    });
    return [
        ...errors,
        ...unexplainedEntries(json),
        ...[...new Set(added)].map((entry) => `${BASELINE}: new exemption ${entry}. Fix the finding instead.`),
    ];
}

/** Every comment in the source, found by the TypeScript parser so that strings are not read as comments. */
function comments(name: string, source: string) {
    const file = ts.createSourceFile(name, source, ts.ScriptTarget.Latest, true);
    const found = new Map<number, ts.CommentRange>();
    const visit = (node: ts.Node) => {
        for (const range of [
            ...(ts.getLeadingCommentRanges(source, node.pos) ?? []),
            ...(ts.getTrailingCommentRanges(source, node.end) ?? []),
        ]) {
            found.set(range.pos, range);
        }
        for (const child of node.getChildren(file)) {
            if (!ts.isJSDoc(child)) {
                visit(child);
            }
        }
    };
    visit(file);
    return [...found.values()].map(({ kind, pos, end }) => ({
        line: file.getLineAndCharacterOfPosition(pos).line,
        text: source.slice(pos + 2, kind === ts.SyntaxKind.MultiLineCommentTrivia ? end - 2 : end).trim(),
    }));
}

/** The script blocks of a Vue file, the only parts oxlint reads. */
function scripts(name: string, source: string) {
    if (!name.endsWith(".vue")) {
        return [{ name, content: source, firstLine: 1 }];
    }
    const { script, scriptSetup } = parse(source).descriptor;
    return [script, scriptSetup].flatMap((block) =>
        block ? [{ name: `${name}.ts`, content: block.content, firstLine: block.loc.start.line }] : []
    );
}

async function unexplainedDisables(root: string, git: Git) {
    const files = git(
        "ls-files",
        "--cached",
        "--others",
        "--exclude-standard",
        "-z",
        "--",
        "*.ts",
        "*.tsx",
        "*.mts",
        "*.cts",
        "*.js",
        "*.jsx",
        "*.mjs",
        "*.cjs",
        "*.vue"
    )
        .stdout.split("\0")
        .filter(Boolean);
    const findings = await Promise.all(
        files.map(async (name) => {
            const file = Bun.file(path.join(root, name));
            const source = (await file.exists()) ? await file.text() : "";
            // Parsing is only worth it for a file that can hold a directive.
            if (!source.includes("-disable")) {
                return [];
            }
            return scripts(name, source).flatMap((block) =>
                comments(block.name, block.content).flatMap(({ line, text }) =>
                    DIRECTIVE.test(text) && !REASON.test(text)
                        ? [`${name}:${block.firstLine + line}: give the lint suppression a reason after " -- ".`]
                        : []
                )
            );
        })
    );
    return findings.flat();
}

/** Every problem in the repository at `root`. */
export async function suppressionErrors(root: string, env: NodeJS.ProcessEnv) {
    const git = gitIn(root);
    return [...(await baselineFindings(root, git, env)), ...(await unexplainedDisables(root, git))];
}

if (import.meta.main) {
    const errors = await suppressionErrors(process.cwd(), process.env);
    if (errors.length > 0) {
        process.stderr.write(`${errors.join("\n")}\n`);
        process.exit(1);
    }
}
