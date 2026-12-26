/** A Redis server that takes one password and answers a PING. */
import { StandIn } from "@/../test/integration-test/contracts/monitor-checks";

/** The commands of one packet: each is an array of texts, and no text of a monitor has a line break. */
function commands(data: Buffer) {
    const lines = data.toString().split("\r\n");
    const found: Array<Array<string>> = [];
    let line = 0;
    while (lines[line]?.startsWith("*")) {
        const length = Number(lines[line]?.slice(1));
        found.push(Array.from({ length }, (_, index) => lines[line + 2 * index + 2] ?? ""));
        line += 2 * length + 1;
    }
    return found;
}

export function redisStandIn(
    password: string,
    refusal = "WRONGPASS invalid username-password pair or user is disabled.",
    /** Without it, a PING gets no answer. */
    isAnswering = true,
    tls?: { key: string; cert: string }
) {
    return new StandIn({
        tls,
        data: (socket, data) => {
            for (const [name = "", ...args] of commands(data)) {
                if (name.toUpperCase() === "AUTH" && args.at(-1) !== password) {
                    socket.write(`-${refusal}\r\n`);
                } else if (isAnswering || name.toUpperCase() !== "PING") {
                    socket.write(name.toUpperCase() === "PING" ? "+PONG\r\n" : "+OK\r\n");
                }
            }
        },
    });
}
