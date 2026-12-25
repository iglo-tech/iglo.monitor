import path from "node:path";
import type * as Effect from "effect/Effect";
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

/** Answers a request for a page or a file of the frontend. Null if there is no such thing. */
export function handleFrontendRequest(request: Request, { runtime, disableFrameSameOrigin }: FrontendContext) {
    if (request.method !== "GET" && request.method !== "HEAD") {
        return null;
    }
    const { pathname } = new URL(request.url);
    return runtime.runPromise(
        FrontendFiles.useSync(({ page, paths }) => {
            if (pageRoutes.some((route) => route.test(pathname))) {
                return htmlResponse(page, { disableFrameSameOrigin });
            }
            const name = pathname.slice(1);
            const file = paths.get(name);
            if (file === undefined) {
                return null;
            }
            const type = MIME_TYPES.get(path.extname(name));
            const compressed = acceptsBrotli(request.headers.get("accept-encoding") ?? "")
                ? paths.get(`${name}.br`)
                : undefined;
            const headers = commonHeaders(
                {
                    ...(type !== undefined && { "Content-Type": type }),
                    ...(compressed !== undefined && { "Content-Encoding": "br", Vary: "Accept-Encoding" }),
                },
                disableFrameSameOrigin
            );
            // Also for HEAD: Bun sends the length of the file without its content.
            return new Response(Bun.file(compressed ?? file), { headers });
        })
    );
}
