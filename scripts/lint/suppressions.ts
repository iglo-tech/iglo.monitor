/**
 * Keeps lint suppressions honest. The baseline may not gain an entry that main lacks, and an inline
 * disable comment needs a reason after " -- ". Run from the repository root.
 */
const BASELINE = "scripts/lint/baseline.json";
const DIRECTIVE = /(?:\/\/|\/\*)\s*(?:eslint|oxlint)-disable/;
const REASON = /\s--\s+[^\s*]/;

function git(...args: Array<string>) {
    const result = Bun.spawnSync(["git", ...args], { stdout: "pipe", stderr: "pipe" });
    return { ok: result.exitCode === 0, stdout: result.stdout.toString() };
}

function entries(json: string) {
    const baseline: unknown = JSON.parse(json);
    if (typeof baseline !== "object" || baseline === null) {
        throw new Error(`${BASELINE} is not an object`);
    }
    return new Set(
        Object.entries<unknown>({ ...baseline }).flatMap(([rule, entry]) =>
            typeof entry === "object" && entry !== null && "files" in entry && Array.isArray(entry.files)
                ? entry.files.map((file) => `${rule} in ${String(file)}`)
                : []
        )
    );
}

async function addedEntries() {
    const fork = git("merge-base", "HEAD", "origin/main");
    if (!fork.ok) {
        return ["Cannot find the fork point with origin/main. Fetch origin/main and its history."];
    }
    // On main the fork point is HEAD itself, so the previous commit is a ceiling too.
    const head = git("rev-parse", "HEAD").stdout;
    const refs = [fork.stdout.trim(), ...(fork.stdout === head ? ["HEAD^1"] : [])];
    const ceilings = refs.flatMap((ref) => {
        const shown = git("show", `${ref}:${BASELINE}`);
        return shown.ok ? [entries(shown.stdout)] : [];
    });
    const file = Bun.file(BASELINE);
    const current = (await file.exists()) ? entries(await file.text()) : new Set<string>();
    return [...current].flatMap((entry) =>
        ceilings.some((ceiling) => !ceiling.has(entry))
            ? [`${BASELINE}: new exemption ${entry}. Fix the finding instead.`]
            : []
    );
}

async function unexplainedDisables() {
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
            const source = Bun.file(name);
            if (!(await source.exists())) {
                return [];
            }
            const lines = (await source.text()).split("\n");
            return lines.flatMap((line, index) =>
                DIRECTIVE.test(line) && !REASON.test(line)
                    ? [`${name}:${index + 1}: give the lint suppression a reason after " -- ".`]
                    : []
            );
        })
    );
    return findings.flat();
}

const errors = [...(await addedEntries()), ...(await unexplainedDisables())];
if (errors.length > 0) {
    process.stderr.write(`${errors.join("\n")}\n`);
    process.exit(1);
}

export {};
