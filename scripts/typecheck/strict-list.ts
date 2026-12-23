/** Letters, digits, `.`, `_`, `-` and `/`: no character that a glob or a URL reads differently. */
const PLAIN_PATH = /^[\w./-]+$/;

/** The entries of strict-directories.txt, for both of its readers: the ratchet and oxlint.config.ts. */
export function parseStrictList(contents: string): Array<string> {
    const entries = contents.split(/\r?\n/).filter(Boolean);
    for (const entry of entries) {
        if (!PLAIN_PATH.test(entry)) {
            throw new Error(
                `scripts/typecheck/strict-directories.txt: '${entry}' may use only letters, digits, '.', '_', '-' and '/'. Rename the path to list it.`
            );
        }
    }
    return entries;
}
