type Handler<Data> = (data: Data) => void;

/** A map whose value depends on its key. */
interface Listeners<Events> {
    get<Name extends keyof Events>(type: Name): Array<Handler<Events[Name]>> | undefined;
    set<Name extends keyof Events>(type: Name, handlers: Array<Handler<Events[Name]>>): void;
}

/** A minimal event emitter, compatible with mitt. `Events` has the data of each event under its name. */
function createEventEmitter<Events extends object>() {
    const listeners: Listeners<Events> = new Map();

    return {
        on<Name extends keyof Events>(type: Name, handler: Handler<Events[Name]>) {
            const handlers = listeners.get(type);
            if (handlers) {
                handlers.push(handler);
            } else {
                listeners.set(type, [handler]);
            }
        },
        off<Name extends keyof Events>(type: Name, handler: Handler<Events[Name]>) {
            const handlers = listeners.get(type);
            if (!handlers) {
                return;
            }
            const index = handlers.indexOf(handler);
            if (index !== -1) {
                handlers.splice(index, 1);
            }
        },
        emit<Name extends keyof Events>(type: Name, event: Events[Name]) {
            const handlers = listeners.get(type);
            if (!handlers) {
                return;
            }
            for (const handler of Array.from(handlers)) {
                handler(event);
            }
        },
    };
}

export { createEventEmitter };
