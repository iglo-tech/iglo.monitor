export default function startMockWebhook() {
    const requests: Array<{ method: string; path: string; body: unknown }> = [];
    const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: async (request) => {
            const body: unknown = await request.json();
            requests.push({ method: request.method, path: new URL(request.url).pathname, body });
            return new Response("OK");
        },
    });
    return {
        url: new URL("/capture", server.url).href,
        requests,
        stop: () => server.stop(true),
    };
}
