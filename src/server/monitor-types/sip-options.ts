import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { UP } from "@/constants";
import { runCommand } from "@/server/command";
import { CheckError, checkError } from "@/server/connection-error";
import { checkFailed } from "@/server/monitor-types/check";
import type { MonitorCheck } from "@/server/monitor-types/check";

const SipSettings = Schema.Struct({ hostname: Schema.Unknown, port: Schema.Unknown, timeout: Schema.Number });

/** The last status line is the final answer. A header may quote another one. */
const lastStatusLine = (output: string) =>
    output
        .split("\n")
        .filter((line) => line.startsWith("SIP/2.0 "))
        .at(-1);

/** Sends one OPTIONS request with sipsak. */
export const sipCheck: MonitorCheck<typeof SipSettings.Type> = {
    config: SipSettings,
    check: Effect.fnUntraced(function* ({ hostname, port, timeout }) {
        const host = String(hostname);
        const { stdout, stderr } = yield* runCommand(
            "sipsak",
            ["-s", `sip:${host}:${String(port)}`, "--from", `sip:sipsak@${host}`, "-v"],
            timeout * 1000
        ).pipe(Effect.mapError(({ cause }) => checkFailed(cause)));

        if (!stdout) {
            if (!stderr) {
                return yield* checkFailed(new CheckError("No output from sipsak"));
            }
            // sipsak reports some answers, such as 401, as its own error.
            const answer = lastStatusLine(stderr);
            return yield* checkFailed(answer ? checkError`${answer.trim()}` : checkError`Error in output: ${stderr}`);
        }
        const answer = lastStatusLine(stdout);
        if (answer?.startsWith("SIP/2.0 200 ")) {
            return { status: UP, msg: answer };
        }
        return yield* checkFailed(
            answer ? checkError`${answer.trim()}` : checkError`No SIP answer in the output of sipsak: ${stdout}`
        );
    }),
};
