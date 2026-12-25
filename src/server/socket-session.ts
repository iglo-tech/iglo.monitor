import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import type { ManagedRuntime } from "effect/ManagedRuntime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { describeFailure } from "@/server/listener-failure";
import { errorMessage } from "@/server/services/error-message";
import { logModule } from "@/server/services/logging";

/** An event that the server does not carry out. The client reads the message. */
export class RequestRefused extends Schema.TaggedError<RequestRefused>()("RequestRefused", {
    message: Schema.String,
    /** The message is a key of the translations. */
    msgi18n: Schema.optional(Schema.Boolean),
    cause: Schema.optional(Schema.Defect()),
}) {}

class ReplyMissing extends Schema.TaggedError<ReplyMissing>()("ReplyMissing", { message: Schema.String }) {}

/** Whether the message of an error is a key of the translations. */
const isTranslated = (error: unknown) =>
    typeof error === "object" && error !== null && "msgi18n" in error && error.msgi18n === true;

/** Code that is not rewritten yet. The client reads the message of whatever it throws. */
export const legacyRequest = <A>(run: () => PromiseLike<A> | A) =>
    Effect.tryPromise({
        try: async () => run(),
        catch: (cause) =>
            new RequestRefused({ message: errorMessage(cause), cause, ...(isTranslated(cause) && { msgi18n: true }) }),
    });

/** For an event without arguments. */
export const NoArguments = Schema.Tuple([]);

interface ListeningSocket {
    on(event: string, listener: (...args: Array<unknown>) => Promise<void>): void;
}

interface SessionSocket extends ListeningSocket {
    readonly userID: number | null;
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

/** Why an event is refused. `cause` is what code that is not rewritten yet has thrown. */
interface Refusal {
    readonly message: string;
    readonly msgi18n?: boolean | undefined;
    readonly cause?: unknown;
}

interface SessionRequest<Args extends Arguments, A, R> extends SessionEvent<Args> {
    /** A client may leave out the last argument. The function for the reply then comes in its place. */
    readonly isLastOptional?: boolean;
    /** The reply to an event that was carried out, if it is not the result with `ok`. Undefined is no reply. */
    readonly answer?: (result: A) => Reply | boolean | undefined;
    /** The reply to a refused event, for an event whose clients expect more or less than the message. */
    readonly refusal?: (refusal: Refusal) => Reply | false;
    /** What the clients hear only after the reply, if the event was carried out. A failure is only logged. */
    readonly afterReply?: (userID: number, args: Args["Type"], result: A) => Effect.Effect<unknown, Refusal, R>;
}

type Handle<Args extends Arguments, A, R> = (userID: number, args: Args["Type"]) => Effect.Effect<A, Refusal, R>;

const notLoggedIn = () => new RequestRefused({ message: "You are not logged in." });

const loggedInUser = (socket: SessionSocket) =>
    Effect.suspend(() => (socket.userID ? Effect.succeed(socket.userID) : Effect.fail(notLoggedIn())));

/**
 * Refuses to continue if the client logged out or changed its account since the event began, or if its connection is
 * closed. A logout in another tab closes it.
 */
export const checkSameClient = (
    socket: Pick<SessionSocket, "userID"> & { readonly connected: boolean },
    userID: number
): Effect.Effect<void, RequestRefused> =>
    Effect.suspend(() => (socket.userID === userID && socket.connected ? Effect.void : Effect.fail(notLoggedIn())));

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

const messageOnly = (refusal: Refusal): Reply & { readonly msg: string } => ({
    ok: false,
    msg: refusal.message,
    ...(isTranslated(refusal) && { msgi18n: true }),
});

/** What the log may say about why part of an event failed. */
export const describeCause = (cause: Cause.Cause<Refusal>) =>
    describeFailure(
        Option.match(Cause.findErrorOption(cause), {
            onNone: () => Cause.squash(cause),
            onSome: (refusal) => refusal.cause ?? refusal,
        })
    );

/** The client already has its reply, so a failure must not reach the transport, which would send a second one. */
const logLateFailure = (event: string) => (cause: Cause.Cause<Refusal>) =>
    Effect.logError(`${event} was carried out, but not everything after its reply: ${describeCause(cause)}`);

export const isReplyFunction = (value: unknown): value is (reply?: unknown) => void => typeof value === "function";

const respond = Effect.fnUntraced(function* (
    event: string,
    reply: unknown,
    answer: unknown
): Effect.fn.Return<void, ReplyMissing> {
    if (!isReplyFunction(reply)) {
        return yield* new ReplyMissing({ message: `There is no function for the reply to ${event}` });
    }
    yield* Effect.sync(() => reply(answer));
});

/**
 * Registers an event that only a logged-in client may send, and that has a reply: what `handle` returns, or the message
 * of its error. The function for the reply follows the arguments of the event. It is missing if the message has no ID.
 * Then valid work is done all the same, and the transport reports an error.
 */
export function onRequest<Args extends Arguments, A extends object, R>(
    runtime: SessionRuntime<R>,
    socket: SessionSocket,
    definition: SessionRequest<Args, A, R>,
    handle: Handle<Args, A, R>
) {
    const { event, args, isLastOptional = false, refusal = messageOnly, afterReply } = definition;
    const answerTo = definition.answer ?? ((result: A) => ({ ok: true, ...result }));
    socket.on(event, (...sent) => {
        const last = args.elements.length - 1;
        const count = isLastOptional && isReplyFunction(sent[last]) ? last : last + 1;
        return runtime.runPromise(
            handleEvent(socket, definition, sent.slice(0, count), (userID, decoded) =>
                Effect.map(handle(userID, decoded), (result) => ({
                    answer: answerTo(result),
                    after: Effect.catchCause(
                        afterReply?.(userID, decoded, result) ?? Effect.void,
                        logLateFailure(event)
                    ),
                }))
            ).pipe(
                Effect.catch((error) => Effect.succeed({ answer: refusal(error), after: Effect.void })),
                Effect.flatMap(({ answer, after }) =>
                    Effect.andThen(answer === undefined ? Effect.void : respond(event, sent[count], answer), after)
                ),
                Effect.asVoid
            )
        );
    });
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

/**
 * Registers an event that every client may send, also without a login. `handle` checks the arguments and returns the
 * whole reply. A missing function for the reply is an error only after the work, as in `onRequest`.
 */
export function onOpenRequest<R>(
    runtime: SessionRuntime<R>,
    socket: ListeningSocket,
    { event, count }: { readonly event: string; readonly count: number },
    handle: (args: ReadonlyArray<unknown>) => Effect.Effect<unknown, unknown, R>
) {
    socket.on(event, (...sent) =>
        runtime.runPromise(
            Effect.flatMap(handle(sent.slice(0, count)), (answer) => respond(event, sent[count], answer))
        )
    );
}
