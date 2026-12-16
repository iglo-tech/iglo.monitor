import path from "path";

// Every iglo.monitor executable embeds the frontend and SQLite template.
// Bun exposes no embedded files in source runs. Its virtual paths vary by OS.
const compiled = Bun.embeddedFiles.length > 0;

function isCompiledBinary() {
    return compiled;
}

/**
 * Directory containing the executable (compiled) or project cwd (source).
 */
function getInstallDir() {
    if (isCompiledBinary()) {
        return path.dirname(process.execPath);
    }

    return process.cwd();
}

/**
 * Default application data directory — `./data` next to the executable.
 */
function defaultDataDir() {
    return path.join(getInstallDir(), "data");
}

/**
 * Resolve a path relative to the install directory.
 */
function resolveFromInstall(...segments: string[]) {
    return path.join(getInstallDir(), ...segments);
}

export { isCompiledBinary, getInstallDir, defaultDataDir, resolveFromInstall };
