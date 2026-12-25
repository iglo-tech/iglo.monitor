import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { decodePathParam, jsonResponse } from "@/server/bun-response";
import { errorMessage } from "@/server/services/error-message";
import { Pushes } from "@/server/services/pushes";

interface ApiContext {
    readonly runtime: { runPromise<A>(effect: Effect.Effect<A, never, Pushes>): Promise<A> };
    readonly disableFrameSameOrigin: boolean;
}

/** Answers a push. Null if the request is something else. */
export function handleApiRequest(request: Request, { runtime, disableFrameSameOrigin }: ApiContext) {
    const { pathname, searchParams } = new URL(request.url);
    const token = /^\/api\/push\/([^/]+)$/.exec(pathname)?.[1];
    if (token === undefined) {
        return null;
    }
    const ping = searchParams.get("ping");
    const push = {
        status: searchParams.get("status") || "up",
        message: searchParams.get("msg") || "OK",
        ping: ping ? Number.parseFloat(ping) : null,
    };
    return runtime.runPromise(
        Pushes.use((pushes) => pushes.receive(decodePathParam(token), push)).pipe(
            Effect.matchCause({
                onSuccess: () => jsonResponse({ ok: true }, { disableFrameSameOrigin }),
                onFailure: (cause) =>
                    jsonResponse(
                        { ok: false, msg: errorMessage(Cause.squash(cause)) },
                        { status: 404, disableFrameSameOrigin }
                    ),
            })
        )
    );
}
