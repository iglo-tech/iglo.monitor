import { MAX_FRAME_LENGTH, MAX_MESSAGE_LENGTH, PIECE } from "@/util/message-limit";

type Listener = (...args: Array<unknown>) => void;

interface EventMessage {
    type: "event";
    event: string;
    args: Array<unknown>;
    id?: string;
}

interface ServerMessage {
    type?: string;
    event?: string;
    id?: string;
    args?: Array<unknown>;
    message?: string;
}

/** The reply of the server, or whether a request was sent before its connection was lost. */
export type RequestResult = { reply: unknown } | { lost: "unsent" | "unanswered" };

const isListener = (value: unknown): value is Listener => typeof value === "function";

class NativeWebSocketClient {
    private readonly baseURL: string | undefined;
    private readonly handlers = new Map<string, Set<Listener>>();
    private readonly callbacks = new Map<string, Listener>();
    /** The requests that end when the connection is lost. */
    private readonly requests = new Map<string, (result: RequestResult) => void>();
    private readonly queue: Array<EventMessage> = [];
    private nextID = 1;
    private manuallyClosed = false;
    private reconnectTimer: ReturnType<typeof setTimeout> | undefined;
    private connectionAttempt = 0;
    private ws: WebSocket;

    constructor(url?: string) {
        this.baseURL = url;
        this.ws = this.connect();
    }

    on(event: string, handler: Listener) {
        const handlers = this.handlers.get(event) ?? new Set();
        this.handlers.set(event, handlers.add(handler));
    }

    /** Sends an event, or keeps it until there is a connection. The callback is dropped if the reply is lost. */
    emit(event: string, ...args: Array<unknown>) {
        const callback = args.at(-1);
        if (!isListener(callback)) {
            this.send({ type: "event", event, args });
            return;
        }
        const id = String(this.nextID++);
        this.callbacks.set(id, callback);
        this.send({ type: "event", event, args: args.slice(0, -1), id });
    }

    /** Sends an event only over the current connection, and always ends: with the reply, or when the connection is lost. */
    request(event: string, args: Array<unknown>): Promise<RequestResult> {
        if (this.ws.readyState !== WebSocket.OPEN) {
            return Promise.resolve({ lost: "unsent" });
        }
        return new Promise((resolve) => {
            const id = String(this.nextID++);
            this.requests.set(id, resolve);
            this.send({ type: "event", event, args, id });
        });
    }

    disconnect() {
        this.manuallyClosed = true;
        this.ws.close();
    }

    private connect() {
        const attempt = ++this.connectionAttempt;
        const ws = new WebSocket(this.resolveWebSocketURL());
        this.ws = ws;

        ws.addEventListener("open", () => {
            if (attempt !== this.connectionAttempt) {
                return;
            }
            this.dispatch("connect");
            for (const message of this.queue.splice(0)) {
                this.send(message);
            }
        });

        ws.addEventListener("message", ({ data }) => {
            if (attempt === this.connectionAttempt) {
                this.handleMessage(String(data));
            }
        });

        ws.addEventListener("error", (event) => {
            if (attempt === this.connectionAttempt) {
                this.dispatch("connect_error", event);
            }
        });

        ws.addEventListener("close", () => {
            if (attempt !== this.connectionAttempt) {
                return;
            }
            this.dispatch("disconnect");
            // An event that was sent gets no reply any more. One that still waits for a connection does.
            const queued = new Set(this.queue.map(({ id }) => id));
            for (const id of this.callbacks.keys()) {
                if (!queued.has(id)) {
                    this.callbacks.delete(id);
                }
            }
            const unanswered = Array.from(this.requests.values());
            this.requests.clear();
            unanswered.forEach((end) => end({ lost: "unanswered" }));
            if (!this.manuallyClosed) {
                clearTimeout(this.reconnectTimer);
                this.reconnectTimer = setTimeout(() => this.connect(), 2000);
            }
        });
        return ws;
    }

    private resolveWebSocketURL() {
        const base = this.baseURL ? new URL(this.baseURL, window.location.href) : new URL(window.location.href);
        base.protocol = base.protocol === "https:" ? "wss:" : "ws:";
        base.pathname = "/ws";
        base.search = "";
        base.hash = "";
        return base.toString();
    }

    private send(message: EventMessage) {
        const text = JSON.stringify(message);
        const bytes = new TextEncoder().encode(text);
        if (bytes.length > MAX_MESSAGE_LENGTH) {
            this.refuse(message);
        } else if (this.ws.readyState === WebSocket.OPEN) {
            if (bytes.length > MAX_FRAME_LENGTH) {
                this.sendInPieces(bytes);
            } else {
                this.ws.send(text);
            }
        } else {
            this.queue.push(message);
        }
    }

    private sendInPieces(bytes: Uint8Array) {
        const length = MAX_FRAME_LENGTH - 1;
        for (let start = 0; start < bytes.length; start += length) {
            const part = bytes.subarray(start, start + length);
            const piece = new Uint8Array(part.length + 1);
            piece[0] = start + length < bytes.length ? PIECE.more : PIECE.last;
            piece.set(part, 1);
            this.ws.send(piece);
        }
    }

    /** Opens a new connection without telling the page. While an event waits for its reply, nothing happens. */
    private renew() {
        if (this.callbacks.size === 0 && this.requests.size === 0) {
            const { ws } = this;
            this.connect();
            ws.close();
        }
    }

    /** Ends the event with an error, because the server would close the connection instead of a reply. */
    private refuse({ event, id }: EventMessage) {
        console.error(`The event ${event} is too large to send`);
        if (id !== undefined) {
            queueMicrotask(() => this.answer(id, [{ ok: false, msg: "messageTooLarge", msgi18n: true }]));
        }
    }

    private handleMessage(raw: string) {
        let message: ServerMessage;
        try {
            message = JSON.parse(raw);
        } catch (error) {
            console.error("Invalid WebSocket message", error);
            return;
        }

        const { type, event, id, args = [] } = message;
        if (type === "event" && event !== undefined) {
            this.dispatch(event, ...args);
        } else if (type === "reply" && id !== undefined) {
            this.answer(id, args);
        } else if (type === "renew") {
            this.renew();
        } else if (type === "error") {
            const isAnswer = id !== undefined && this.answer(id, [{ ok: false, msg: message.message }]);
            if (!isAnswer) {
                console.error("WebSocket protocol error", message.message);
            }
        }
    }

    /** Whether something still waited for this answer. */
    private answer(id: string, args: Array<unknown>) {
        const callback = this.callbacks.get(id);
        const end = this.requests.get(id);
        this.callbacks.delete(id);
        this.requests.delete(id);
        callback?.(...args);
        end?.({ reply: args[0] });
        return callback !== undefined || end !== undefined;
    }

    private dispatch(event: string, ...args: Array<unknown>) {
        this.handlers.get(event)?.forEach((handler) => handler(...args));
    }
}

export function createNativeWebSocket(url?: string) {
    return new NativeWebSocketClient(url);
}
