interface ResponseOptions {
    readonly disableFrameSameOrigin: boolean;
    readonly status?: number;
}

/** The headers of every answer, together with those of this one. */
export function commonHeaders(headers: Record<string, string>, disableFrameSameOrigin: boolean) {
    return disableFrameSameOrigin ? headers : { ...headers, "X-Frame-Options": "SAMEORIGIN" };
}

function bodyResponse(type: string, body: string, { disableFrameSameOrigin, status = 200 }: ResponseOptions) {
    return new Response(body, { status, headers: commonHeaders({ "Content-Type": type }, disableFrameSameOrigin) });
}

export const jsonResponse = (data: unknown, options: ResponseOptions) =>
    bodyResponse("application/json; charset=utf-8", JSON.stringify(data), options);

export const textResponse = (body: string, options: ResponseOptions) =>
    bodyResponse("text/plain; charset=utf-8", body, options);

export const htmlResponse = (body: string, options: ResponseOptions) =>
    bodyResponse("text/html; charset=utf-8", body, options);

export const redirectResponse = (location: string, { disableFrameSameOrigin, status = 302 }: ResponseOptions) =>
    new Response(null, { status, headers: commonHeaders({ Location: location }, disableFrameSameOrigin) });
