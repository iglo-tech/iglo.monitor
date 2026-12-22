// @ts-nocheck
"use strict";

function applyCommonHeaders(headers, disableFrameSameOrigin) {
    if (!disableFrameSameOrigin) {
        headers.set("X-Frame-Options", "SAMEORIGIN");
    }
}

function createHeaders({ type, headers, disableFrameSameOrigin } = {}) {
    const result = new Headers(headers || {});
    if (type) {
        result.set("Content-Type", type);
    }
    applyCommonHeaders(result, disableFrameSameOrigin);
    return result;
}

function bodyResponse(body, options = {}) {
    return new Response(body, {
        status: options.status || 200,
        headers: createHeaders(options),
    });
}

function jsonResponse(data, options = {}) {
    return bodyResponse(JSON.stringify(data), {
        ...options,
        type: "application/json; charset=utf-8",
    });
}

function textResponse(body, options = {}) {
    return bodyResponse(body, {
        ...options,
        type: options.type || "text/plain; charset=utf-8",
    });
}

function htmlResponse(body, options = {}) {
    return bodyResponse(body, {
        ...options,
        type: "text/html; charset=utf-8",
    });
}

function redirectResponse(location, options = {}) {
    return new Response(null, {
        status: options.status || 302,
        headers: createHeaders({
            ...options,
            headers: {
                ...(options.headers || {}),
                Location: location,
            },
        }),
    });
}

function decodePathParam(value) {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

export {
    applyCommonHeaders,
    createHeaders,
    decodePathParam,
    htmlResponse,
    jsonResponse,
    redirectResponse,
    textResponse,
};
