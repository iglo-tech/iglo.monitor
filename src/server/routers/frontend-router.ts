import path from "node:path";
import * as Effect from "effect/Effect";
import { commonHeaders, htmlResponse } from "@/server/bun-response";
import { FrontendFiles } from "@/server/services/frontend-files";

const MIME_TYPES: ReadonlyMap<string, string> = new Map([
    [".br", "application/octet-stream"],
    [".css", "text/css; charset=utf-8"],
    [".gif", "image/gif"],
    [".gz", "application/gzip"],
    [".html", "text/html; charset=utf-8"],
    [".ico", "image/x-icon"],
    [".jpg", "image/jpeg"],
    [".jpeg", "image/jpeg"],
    [".js", "text/javascript; charset=utf-8"],
    [".json", "application/json; charset=utf-8"],
    [".map", "application/json; charset=utf-8"],
    [".png", "image/png"],
    [".svg", "image/svg+xml"],
    [".txt", "text/plain; charset=utf-8"],
    [".wasm", "application/wasm"],
    [".webmanifest", "application/manifest+json"],
    [".webp", "image/webp"],
    [".woff", "font/woff"],
    [".woff2", "font/woff2"],
]);

const pageRoutes = [
    /^\/(?:index\.html|setup|empty|list|add|add-maintenance)\/?$/i,
    /^\/dashboard(?:\/[^/]+)?\/?$/i,
    /^\/(?:clone|edit)\/[^/]+\/?$/i,
    /^\/settings(?:\/(?:general|appearance|notifications|reverse-proxy|tags|monitor-history|docker-hosts|remote-browsers|security|api-keys|proxies|about))?\/?$/i,
    /^\/maintenance(?:\/(?:edit|clone)\/[^/]+)?\/?$/i,
] as const;

interface FrontendContext {
    readonly runtime: { runPromise<A>(effect: Effect.Effect<A, never, FrontendFiles>): Promise<A> };
    readonly disableFrameSameOrigin: boolean;
}

/** A weight of 0 refuses an encoding. */
function acceptsBrotli(header: string) {
    return header
        .toLowerCase()
        .split(",")
        .map((part) => part.split(";").map((value) => value.trim()))
        .some(
            ([name, ...parameters]) => name === "br" && !parameters.some((value) => /^q\s*=\s*0(?:\.0*)?$/.test(value))
        );
}

/** Undefined if the file is gone, because the frontend was built again while the server runs from source. */
const openFile = Effect.fnUntraced(function* (location: string | undefined) {
    if (location === undefined) {
        return undefined;
    }
    const file = Bun.file(location);
    return (yield* Effect.promise(() => file.exists())) ? file : undefined;
});

const fileResponse = Effect.fnUntraced(function* (
    request: Request,
    name: string,
    paths: ReadonlyMap<string, string>,
    disableFrameSameOrigin: boolean
) {
    const compressed = acceptsBrotli(request.headers.get("accept-encoding") ?? "")
        ? yield* openFile(paths.get(`${name}.br`))
        : undefined;
    const file = compressed ?? (yield* openFile(paths.get(name)));
    if (file === undefined) {
        return null;
    }
    const type = MIME_TYPES.get(path.extname(name));
    const isHead = request.method === "HEAD";
    const headers = commonHeaders(
        {
            ...(type !== undefined && { "Content-Type": type }),
            ...(compressed !== undefined && { "Content-Encoding": "br", Vary: "Accept-Encoding" }),
            // With the file as content, Bun 1.5 would answer HEAD with a part of it if the client asks for one.
            ...(isHead && { "Content-Length": String(file.size) }),
        },
        disableFrameSameOrigin
    );
    return new Response(isHead ? null : file, { headers });
});

/** Answers a request for a page or a file of the frontend. Null if there is no such thing. */
export function handleFrontendRequest(request: Request, { runtime, disableFrameSameOrigin }: FrontendContext) {
    if (request.method !== "GET" && request.method !== "HEAD") {
        return null;
    }
    const { pathname } = new URL(request.url);
    return runtime.runPromise(
        FrontendFiles.use(({ page, paths }) =>
            pageRoutes.some((route) => route.test(pathname))
                ? Effect.succeed(htmlResponse(page, { disableFrameSameOrigin }))
                : fileResponse(request, pathname.slice(1), paths, disableFrameSameOrigin)
        )
    );
}
