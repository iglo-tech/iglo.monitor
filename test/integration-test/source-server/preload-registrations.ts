import { EventEmitter } from "node:events";
import fs from "node:fs";

type Socket = EventEmitter & { id?: string };
type Listener = Parameters<EventEmitter["on"]>[1];

/** Writes a line for each listener that a socket gets: the ID of the socket and the event. */
EventEmitter.prototype.on = function on(this: Socket, event: string | symbol, listener: Listener) {
    if (this.constructor.name === "BunRealtimeSocket") {
        fs.appendFileSync(process.env.TEST_REGISTRATIONS ?? "", `${this.id} ${String(event)}\n`);
    }
    // An alias of the original `on`.
    return this.addListener(event, listener);
};
