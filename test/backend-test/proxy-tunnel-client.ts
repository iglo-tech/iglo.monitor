import * as Effect from "effect/Effect";
import { openProxyTunnel } from "@/server/proxy-tunnel";
import { inspectRemoteCertificate } from "@/server/tls-cert";

// The trusted certificates of a process are set when it starts, so `proxy-tunnel.test.ts` runs this one.
const [host, port, target] = process.argv.slice(2);
const login = { auth: true, username: "user", password: "proxy-password" };
const result = await Effect.runPromise(
    Effect.scoped(
        openProxyTunnel({ protocol: "https", host, port: Number(port), ...login }, `${target}:443`, 10_000).pipe(
            Effect.flatMap((tunnel) => Effect.promise(() => inspectRemoteCertificate(target, 443, 10_000, tunnel)))
        )
    )
).then(
    (inspected) => ({ inspected }),
    (error: unknown) => ({ error: String(error) })
);
process.stdout.write(`\n${JSON.stringify(result)}`);
process.exit(0);
