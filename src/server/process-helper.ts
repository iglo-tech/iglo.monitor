import fs from "fs";

interface Options {
    cwd?: string;
    /** Added to the environment of this process. */
    env?: Record<string, string | undefined>;
}

interface AsyncOptions extends Options {
    /** In milliseconds. The command is killed then. */
    timeout?: number;
}

function toText(output: Buffer | undefined) {
    return output ? output.toString("utf8") : "";
}

async function runCommand(command: string, args: Array<string> = [], options: AsyncOptions = {}) {
    const subprocess = Bun.spawn([command, ...args], {
        cwd: options.cwd,
        env: options.env ? { ...process.env, ...options.env } : process.env,
        stdout: "pipe",
        stderr: "pipe",
    });

    let timeout: Timer | undefined;
    if (options.timeout) {
        timeout = setTimeout(() => subprocess.kill("SIGKILL"), options.timeout);
    }

    try {
        const [stdout, stderr, code] = await Promise.all([
            new Response(subprocess.stdout).text(),
            new Response(subprocess.stderr).text(),
            subprocess.exited,
        ]);
        return { code, signal: null, stdout, stderr };
    } finally {
        clearTimeout(timeout);
    }
}

async function runCommandChecked(command: string, args: Array<string> = [], options: AsyncOptions = {}) {
    const result = await runCommand(command, args, options);
    if (result.code !== 0) {
        const message = result.stderr || result.stdout || `${command} exited with code ${result.code}`;
        throw Object.assign(new Error(message), { result });
    }
    return result;
}

function runCommandSync(command: string, args: Array<string> = [], options: Options = {}) {
    const result = Bun.spawnSync([command, ...args], {
        cwd: options.cwd,
        env: options.env ? { ...process.env, ...options.env } : process.env,
        stdout: "pipe",
        stderr: "pipe",
    });
    return {
        code: result.exitCode,
        signal: null,
        stdout: toText(result.stdout),
        stderr: toText(result.stderr),
    };
}

async function commandExists(command: string, timeout = 5000) {
    if (!command) {
        return false;
    }

    if (command.includes("/") || command.includes("\\")) {
        try {
            await fs.promises.access(command, fs.constants.X_OK);
            return true;
        } catch {
            return false;
        }
    }

    const result =
        process.platform === "win32"
            ? await runCommand("where", [command], { timeout })
            : await runCommand("sh", ["-c", `command -v "$1"`, "sh", command], { timeout });
    return result.code === 0;
}

export { commandExists, runCommand, runCommandChecked, runCommandSync };
