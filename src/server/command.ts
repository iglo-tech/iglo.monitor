import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { errorMessage } from "@/server/services/error-message";

/** The program could not be started, or its output could not be read. The cause is what was thrown. */
export class CommandFailed extends Schema.TaggedError<CommandFailed>()("CommandFailed", {
    message: Schema.String,
    cause: Schema.Defect(),
}) {}

const failed = (cause: unknown) => new CommandFailed({ message: errorMessage(cause), cause });

/**
 * Runs a program to its end. After `timeoutMs` it is killed, which shows in the exit code. An interruption kills it too,
 * and waits until it is gone.
 */
export const runCommand = (command: string, args: ReadonlyArray<string>, timeoutMs: number) =>
    Effect.acquireUseRelease(
        Effect.try({
            try: () =>
                Bun.spawn([command, ...args], {
                    // oxlint-disable-next-line iglo/no-process-env -- The program gets the environment as it is now.
                    env: process.env,
                    stdout: "pipe",
                    stderr: "pipe",
                    timeout: Math.ceil(timeoutMs),
                    killSignal: "SIGKILL",
                }),
            catch: failed,
        }),
        (subprocess) =>
            Effect.tryPromise({
                try: async () => {
                    const [stdout, stderr, code] = await Promise.all([
                        new Response(subprocess.stdout).text(),
                        new Response(subprocess.stderr).text(),
                        subprocess.exited,
                    ]);
                    return { code, stdout, stderr };
                },
                catch: failed,
            }),
        (subprocess) =>
            Effect.promise(() => {
                subprocess.kill("SIGKILL");
                return subprocess.exited;
            })
    );
