/** An MQTT broker with retained messages by topic. It takes one login, or any if none is given. */
import { Aedes } from "aedes";
import net from "node:net";
import { eventually } from "@/../test/integration-test/contracts/monitor-checks";

export async function mqttBroker(
    messages: Record<string, string | Buffer>,
    login?: { readonly username: string; readonly password: string }
) {
    const broker = await Aedes.createBroker();
    broker.authenticate = (_client, username, sent, done) =>
        done(null, login === undefined || (username === login.username && sent?.toString() === login.password));
    for (const [topic, payload] of Object.entries(messages)) {
        await new Promise<void>((resolve) => {
            broker.publish({ cmd: "publish", topic, payload, qos: 0, retain: true, dup: false }, () => resolve());
        });
    }
    const sockets = new Set<net.Socket>();
    const listener = net.createServer((socket) => {
        sockets.add(socket);
        socket.on("close", () => sockets.delete(socket));
        broker.handle(socket);
    });
    const subscribed: Array<string> = [];
    broker.on("subscribe", (subscriptions) => void subscribed.push(...subscriptions.map(({ topic }) => topic)));
    await new Promise<void>((resolve) => {
        listener.listen(0, "127.0.0.1", resolve);
    });
    const address = listener.address();
    if (address === null || typeof address === "string") {
        throw new Error("The broker does not listen on a port");
    }
    return {
        port: address.port,
        subscribed,
        handle: (stream: Parameters<typeof broker.handle>[0]) => void broker.handle(stream),
        /** Waits until every client has gone. */
        allClosed: (timeout = 5000) => eventually(() => sockets.size === 0, timeout),
        [Symbol.dispose]: () => {
            listener.close();
            for (const socket of sockets) {
                socket.destroy();
            }
            broker.close();
        },
    };
}
