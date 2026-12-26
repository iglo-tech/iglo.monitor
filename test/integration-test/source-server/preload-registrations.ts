import { EventEmitter } from "node:events";
import fs from "node:fs";

type Socket = EventEmitter & { id?: string };
type Listener = Parameters<EventEmitter["on"]>[1];

function write(socket: Socket, event: string | symbol) {
    if (socket.constructor.name === "BunRealtimeSocket") {
        fs.appendFileSync(process.env.TEST_REGISTRATIONS ?? "", `${socket.id} ${String(event)}\n`);
    }
}

/** Writes a line for each listener that a socket gets: the ID of the socket, the event, and whether it refuses a client without a login. */
EventEmitter.prototype.on = function on(this: Socket, event: string | symbol, listener: Listener) {
    write(this, "refuse" in listener ? `${String(event)} refuses` : event);
    // An alias of the original `on`.
    return this.addListener(event, listener);
};

// oxlint-disable-next-line typescript/unbound-method -- The replacement below calls it with its own `this`.
const emit: (this: Socket, event: string | symbol, ...args: Array<unknown>) => boolean = EventEmitter.prototype.emit;

/** Writes a line when the server runs the listeners of a socket for its own event, `disconnect`. */
EventEmitter.prototype.emit = function runListeners(this: Socket, event: string | symbol, ...args: Array<unknown>) {
    write(this, `runs-${String(event)}`);
    return Boolean(emit.call(this, event, ...args));
};
