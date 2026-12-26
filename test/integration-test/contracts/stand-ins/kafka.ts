/** A Kafka broker with one topic, "shop", of one partition. It speaks the oldest versions of the protocol. */
import type { Socket } from "bun";
import { StandIn } from "@/../test/integration-test/contracts/monitor-checks";

const int16 = (value: number) => {
    const bytes = Buffer.alloc(2);
    bytes.writeInt16BE(value);
    return bytes;
};
const int32 = (value: number) => {
    const bytes = Buffer.alloc(4);
    bytes.writeInt32BE(value);
    return bytes;
};
const text = (value: string) => Buffer.concat([int16(Buffer.byteLength(value)), Buffer.from(value)]);
const list = (...items: Array<Buffer>) => Buffer.concat([int32(items.length), ...items]);

const REQUESTS = { 0: "produce", 3: "metadata", 17: "handshake", 18: "versions", 36: "login" } as const;
type Request = (typeof REQUESTS)[keyof typeof REQUESTS];

const isRequest = (key: number): key is keyof typeof REQUESTS => key in REQUESTS;

interface Behaviour {
    /** The broker reads this request and never answers it. */
    readonly mutedAt?: Request;
    /** The only password that it accepts. Without it, the broker asks for none. */
    readonly password?: string;
    /** What it says about another password. */
    readonly refusal?: string;
    /** The code of the protocol for a topic that cannot be used, or a message that is refused. */
    readonly topicError?: number;
    readonly messageError?: number;
}

export function kafkaStandIn({
    mutedAt,
    password,
    refusal = "Authentication failed",
    topicError = 0,
    messageError = 0,
}: Behaviour = {}) {
    const requests: Array<Request> = [];
    const messages: Array<string> = [];
    const pending = new WeakMap<Socket<undefined>, Buffer>();

    const answers: Record<Request, (body: Buffer, port: number) => Buffer> = {
        versions: () =>
            Buffer.concat([
                int16(0),
                list(...Object.keys(REQUESTS).map((key) => Buffer.concat([int16(Number(key)), int16(0), int16(0)]))),
                int32(0),
            ]),
        handshake: () => Buffer.concat([int16(0), list(text("PLAIN"))]),
        login: (body) =>
            body.toString().endsWith(`\0${password}`)
                ? Buffer.concat([int16(0), int16(-1), int32(0)])
                : Buffer.concat([int16(58), text(refusal), int32(0)]),
        metadata: (_body, port) => {
            const partition = Buffer.concat([int16(0), int32(0), int32(1), list(int32(1)), list(int32(1))]);
            const topic = Buffer.concat([int16(topicError), text("shop"), topicError === 0 ? list(partition) : list()]);
            return Buffer.concat([list(Buffer.concat([int32(1), text("127.0.0.1"), int32(port)])), list(topic)]);
        },
        produce: (body) => {
            messages.push(body.toString("latin1"));
            const partition = Buffer.concat([int32(0), int16(messageError), Buffer.alloc(8)]);
            return list(Buffer.concat([text("shop"), list(partition)]));
        },
    };

    const target: StandIn = new StandIn({
        data: (socket, chunk) => {
            let rest = Buffer.concat([pending.get(socket) ?? Buffer.alloc(0), chunk]);
            while (rest.length >= 4 && rest.length >= 4 + rest.readInt32BE(0)) {
                const end = 4 + rest.readInt32BE(0);
                const frame = rest.subarray(4, end);
                rest = rest.subarray(end);
                const key = frame.readInt16BE(0);
                if (!isRequest(key)) {
                    throw new Error(`The stand-in does not know the Kafka request ${key}`);
                }
                const name = REQUESTS[key];
                requests.push(name);
                if (name !== mutedAt) {
                    const answer = answers[name](frame.subarray(10 + frame.readInt16BE(8)), target.port);
                    socket.write(Buffer.concat([int32(4 + answer.length), frame.subarray(4, 8), answer]));
                }
            }
            pending.set(socket, Buffer.from(rest));
        },
    });
    return {
        requests,
        messages,
        port: target.port,
        allClosed: (timeout?: number) => target.allClosed(timeout),
        [Symbol.dispose]: () => target[Symbol.dispose](),
    };
}
