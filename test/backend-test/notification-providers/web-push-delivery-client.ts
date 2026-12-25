import * as Effect from "effect/Effect";
import webpush from "web-push";
import { sendWebPush } from "@/server/web-push-delivery";

const [endpoint = "", p256dh = "", auth = "", publicKey = "", privateKey = "", proxy] = process.argv.slice(2);
const request = webpush.generateRequestDetails({ endpoint, keys: { p256dh, auth } }, "Contract Testing", {
    vapidDetails: { subject: "https://example.test", publicKey, privateKey },
});
const result = await Effect.runPromise(
    sendWebPush(request, proxy).pipe(
        Effect.match({
            onSuccess: () => "delivered",
            onFailure: ({ cause }) => (cause instanceof Error && "code" in cause ? String(cause.code) : String(cause)),
        })
    )
);
process.stdout.write(`${result}\n`);
process.exit(0);
