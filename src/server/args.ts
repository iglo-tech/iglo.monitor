export type Arguments = Record<string, string | boolean>;

/** Reads `--name=value`, `--name value` and `--name`. The last of repeated options wins. */
export function parseArgs(argv: ReadonlyArray<string>) {
    const args: Arguments = {};
    const tokens = argv.slice(2);

    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        if (!token?.startsWith("--")) {
            continue;
        }

        const arg = token.slice(2);
        const equalsIndex = arg.indexOf("=");
        if (equalsIndex !== -1) {
            args[arg.slice(0, equalsIndex)] = arg.slice(equalsIndex + 1);
            continue;
        }

        const nextToken = tokens[i + 1];
        if (nextToken && !nextToken.startsWith("--")) {
            args[arg] = nextToken;
            i++;
        } else {
            args[arg] = true;
        }
    }

    return args;
}

/** The arguments for a log line, without the values of secrets. */
export const redactArgs = (args: Arguments): Arguments =>
    Object.fromEntries(
        Object.entries(args).map(([name, value]) => [name, /pass|secret|token/i.test(name) ? "[redacted]" : value])
    );
