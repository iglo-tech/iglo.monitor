import * as Effect from "effect/Effect";
import type { ManagedRuntime } from "effect/ManagedRuntime";
import * as Schema from "effect/Schema";
import { errorMessage } from "@/server/services/error-message";
import { logModule } from "@/server/services/logging";

/** An event that the server does not carry out. The client reads the message. */
export class RequestRefused extends Schema.TaggedError<RequestRefused>()("RequestRefused", {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
}) {}

class ReplyMissing extends Schema.TaggedError<ReplyMissing>()("ReplyMissing", { message: Schema.String }) {}

/** Code that is not rewritten yet. The client reads the message of whatever it throws. */
export const legacyRequest = <A>(run: () => PromiseLike<A> | A) =>
    Effect.tryPromise({
        try: async () => run(),
        catch: (cause) => new RequestRefused({ message: errorMessage(cause), cause }),
    });

/** For an event without arguments. */
export const NoArguments = Schema.Tuple([]);

interface SessionSocket {
    readonly userID: number | null;
    on(event: string, listener: (...args: Array<unknown>) => Promise<void>): void;
}

export type SessionRuntime<R> = Pick<ManagedRuntime<R, unknown>, "runPromise">;

/** The arguments of an event, without the function for the reply. */
type Arguments = Schema.Tuple<ReadonlyArray<Schema.Decoder<unknown>>>;

interface SessionEvent<Args extends Arguments> {
    readonly event: string;
    readonly args: Args;
    /** The message if the arguments do not match, for an event that already has its own. */
    readonly invalid?: string;
}

type Handle<Args extends Arguments, A, R> = (
    userID: number,
    args: Args["Type"]
) => Effect.Effect<A, { readonly message: string }, R>;

const loggedInUser = (socket: SessionSocket) =>
    Effect.suspend(() =>
        socket.userID
            ? Effect.succeed(socket.userID)
            : Effect.fail(new RequestRefused({ message: "You are not logged in." }))
    );

/**
 * Checks the login, then the arguments, and only then starts the work. The account is read before that, because the
 * client can log out or change it meanwhile. More arguments than the event has are left out.
 */
const handleEvent = <Args extends Arguments, A, R>(
    socket: SessionSocket,
    { args, invalid = "Invalid arguments." }: SessionEvent<Args>,
    sent: ReadonlyArray<unknown>,
    handle: Handle<Args, A, R>
) =>
    Effect.flatMap(loggedInUser(socket), (userID) =>
        Schema.decodeUnknownEffect(args)(sent.slice(0, args.elements.length)).pipe(
            Effect.mapError(() => new RequestRefused({ message: invalid })),
            Effect.flatMap((decoded) => handle(userID, decoded))
        )
    );

interface Reply {
    readonly ok: boolean;
}

const isReplyFunction = (value: unknown): value is (reply: Reply) => void => typeof value === "function";

/**
 * Registers an event that only a logged-in client may send, and that has a reply: what `handle` returns, or the message
 * of its error. The function for the reply follows the arguments of the event. It is missing if the message has no ID.
 * Then valid work is done all the same, and the transport reports an error.
 */
export function onRequest<Args extends Arguments, A extends object, R>(
    runtime: SessionRuntime<R>,
    socket: SessionSocket,
    definition: SessionEvent<Args>,
    handle: Handle<Args, A, R>
) {
    const { event, args } = definition;
    socket.on(event, (...sent) =>
        runtime.runPromise(
            handleEvent(socket, definition, sent, handle).pipe(
                Effect.match({
                    onSuccess: (result) => ({ ok: true, ...result }),
                    onFailure: ({ message }) => ({ ok: false, msg: message }),
                }),
                Effect.flatMap((answer) => {
                    const reply = sent[args.elements.length];
                    return isReplyFunction(reply)
                        ? Effect.sync(() => reply(answer))
                        : Effect.fail(new ReplyMissing({ message: `There is no function for the reply to ${event}` }));
                })
            )
        )
    );
}

/** Registers an event that only a logged-in client may send, and that has no reply. The log gets the error. */
export function onNotice<Args extends Arguments, A, R>(
    runtime: SessionRuntime<R>,
    socket: SessionSocket,
    definition: SessionEvent<Args> & { readonly module: string },
    handle: Handle<Args, A, R>
) {
    socket.on(definition.event, (...sent) =>
        runtime.runPromise(
            handleEvent(socket, definition, sent, handle).pipe(
                Effect.matchEffect({
                    onSuccess: () => Effect.void,
                    onFailure: ({ message }) => Effect.logWarning(message),
                }),
                Effect.annotateLogs(logModule(definition.module))
            )
        )
    );
}
