import type { Server } from "bun";
import type { Input } from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

/**
 * Takes no new connections, lets `finishWork` end what is still running, and waits until every reply is out. Returns
 * false if a client has not read its reply within the limit. The caller closes the connections that are left.
 */
export const finishReplies = Effect.fnUntraced(function* (
    httpServer: Pick<Server<unknown>, "stop" | "pendingRequests"> | undefined,
    finishWork: () => PromiseLike<void>,
    limit: Input = "5 seconds"
) {
    // Before the work, so that a later request is refused instead of waiting for a server that is about to end.
    void httpServer?.stop();
    yield* Effect.promise(finishWork);
    if (httpServer === undefined) {
        return true;
    }
    // The promise of `stop` also waits for connections that never sent a request, such as those of a port check.
    const repliesSent = Effect.gen(function* () {
        while (httpServer.pendingRequests > 0) {
            yield* Effect.sleep("10 millis");
        }
    });
    return Option.isSome(yield* Effect.timeoutOption(repliesSent, limit));
});
