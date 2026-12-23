/**
 * Fails on directives that silence vue-tsc in Vue files. oxlint reads only the script blocks, so it
 * cannot see template comments. Checks the files given as arguments, or every Vue file.
 */
const listed = process.argv.slice(2);
const files =
    listed.length > 0
        ? listed
        : Bun.spawnSync(["git", "ls-files", "--cached", "--others", "--exclude-standard", "-z", "--", "*.vue"])
              .stdout.toString()
              .split("\0")
              .filter(Boolean);

const findings = await Promise.all(
    files.map(async (file) => {
        const source = Bun.file(file);
        if (!(await source.exists())) {
            return [];
        }
        const lines = (await source.text()).split("\n");
        return lines.flatMap((line, index) => {
            const directive = /@(?:vue-ignore|vue-skip|ts-ignore)\b/.exec(line)?.[0];
            return directive ? [`${file}:${index + 1}: ${directive} is not allowed; fix the type error instead.`] : [];
        });
    })
);

const errors = findings.flat();
if (errors.length > 0) {
    process.stderr.write(`${errors.join("\n")}\n`);
    process.exit(1);
}

export {};
