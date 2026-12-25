import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import { jsonResponse } from "@/server/bun-response";
import { describeFailure } from "@/server/listener-failure";
import { REQUEST_FAILED } from "@/server/services/error-message";
import { logModule } from "@/server/services/logging";
import { Pushes } from "@/server/services/pushes";

interface ApiContext {
    readonly runtime: { runPromise<A>(effect: Effect.Effect<A, never, Pushes>): Promise<A> };
    readonly disableFrameSameOrigin: boolean;
}

function decodePathParam(value: string) {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

const DATABASE_CODE = /^SQLITE_[A-Z_]+$/;

/** The text of an error can have the token or the message of the push in it, so the log gets the code and the class. */
function describe(error: unknown) {
    const cause = error instanceof Error ? (error.cause ?? error) : error;
    const code = cause instanceof Error && "code" in cause ? String(cause.code) : "";
    return DATABASE_CODE.test(code) ? `${code}. ${describeFailure(cause)}` : describeFailure(cause);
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
    const refuse = (msg: string) => jsonResponse({ ok: false, msg }, { status: 404, disableFrameSameOrigin });
    return runtime.runPromise(
        Pushes.use((pushes) => pushes.receive(decodePathParam(token), push)).pipe(
            Effect.map(() => jsonResponse({ ok: true }, { disableFrameSameOrigin })),
            Effect.catchTag("PushRefused", ({ message }) => Effect.succeed(refuse(message))),
            Effect.catchCause((cause) =>
                Effect.as(Effect.logError(`A push failed: ${describe(Cause.squash(cause))}`), refuse(REQUEST_FAILED))
            ),
            Effect.annotateLogs(logModule("router"))
        )
    );
}
