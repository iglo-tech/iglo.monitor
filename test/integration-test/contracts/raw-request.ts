import { once } from "node:events";
import net from "node:net";
import type { ContractServer } from "./harness";

/**
 * Sends a request as it is, for what `fetch` cannot send or would repair. The server has to close the connection:
 * a request of HTTP/1.1 needs `Connection: close`.
 */
export async function sendRaw({ url }: ContractServer, lines: Array<string>, content = "") {
    const socket = net.connect(Number(new URL(url).port), "127.0.0.1");
    socket.write(`${lines.join("\r\n")}\r\n\r\n${content}`);
    const parts: Array<Buffer> = [];
    socket.on("data", (part) => parts.push(part));
    await once(socket, "close");
    const [head = "", body] = Buffer.concat(parts).toString().split("\r\n\r\n");
    const [status = "", ...headers] = head.split("\r\n");
    const values = headers.map((header): [string, string] => {
        const [name = "", ...value] = header.split(": ");
        return [name, value.join(": ")];
    });
    return { status: Number(status.split(" ")[1]), headers: new Headers(values), body };
}
