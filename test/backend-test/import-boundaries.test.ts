import { describe, expect, test } from "bun:test";

const lazyMonitorInputs = [
    "src/server/ping.ts",
    "src/server/radius.ts",
    "src/server/kafka.ts",
    "src/server/json-query.ts",
    "src/server/tls-cert.ts",
];
const lazyCoreHttpMonitorInputs = [
    "src/server/monitor-http.ts",
    "src/server/oauth-client-credentials.ts",
    "src/server/proxy-validation.ts",
];
const sharedCoreHttpInputs = ["src/server/http-client.ts", "src/server/http-utils.ts"];

type Metafile = NonNullable<Awaited<ReturnType<typeof Bun.build>>["metafile"]>;

function collectStaticInputs(metafile: Metafile, outputPath: string, visited = new Set<string>()): string[] {
    if (visited.has(outputPath)) {
        return [];
    }
    visited.add(outputPath);

    const output = metafile.outputs[outputPath];
    if (!output) {
        return [];
    }

    return [
        ...Object.keys(output.inputs || {}),
        ...output.imports
            .filter((item) => item.kind !== "dynamic-import")
            .flatMap((item) => collectStaticInputs(metafile, item.path, visited)),
    ];
}

function collectOutputInputs(metafile: Metafile, outputPath: string, visited = new Set<string>()): string[] {
    if (visited.has(outputPath)) {
        return [];
    }
    visited.add(outputPath);

    const output = metafile.outputs[outputPath];
    if (!output) {
        return [];
    }

    return [
        ...Object.keys(output.inputs || {}),
        ...output.imports.flatMap((item) => collectOutputInputs(metafile, item.path, visited)),
    ];
}

function collectDynamicInputs(metafile: Metafile, outputPath: string) {
    return metafile.outputs[outputPath]!.imports.filter((item) => item.kind === "dynamic-import").flatMap((item) =>
        collectOutputInputs(metafile, item.path)
    );
}

async function bundleInputs(entrypoint: string) {
    const result = await Bun.build({
        entrypoints: [entrypoint],
        target: "bun",
        format: "esm",
        splitting: true,
        metafile: true,
    });

    expect(result.success).toBe(true);
    const metafile = result.metafile!;
    const entryOutputPath = Object.keys(metafile.outputs).find(
        (outputPath) => metafile.outputs[outputPath]!.entryPoint === entrypoint
    );
    expect(entryOutputPath).toBeDefined();
    return {
        eagerInputs: collectStaticInputs(metafile, entryOutputPath!),
        dynamicInputs: collectDynamicInputs(metafile, entryOutputPath!),
    };
}

async function expectDynamicDependency(entrypoint: string, dependency: string) {
    const { eagerInputs, dynamicInputs } = await bundleInputs(entrypoint);

    expect(eagerInputs.some((input) => input.includes(`node_modules/${dependency}/`))).toBe(false);
    expect(dynamicInputs.some((input) => input.includes(`node_modules/${dependency}/`))).toBe(true);
}

describe("compiled import boundaries", () => {
    test("keeps constants and logging independent from JSONata", async () => {
        const result = await Bun.build({
            entrypoints: ["src/constants.ts", "src/server/logger.ts"],
            target: "bun",
            metafile: true,
        });

        expect(result.success).toBe(true);
        expect(JSON.stringify(result.metafile)).not.toContain("jsonata");
    });

    test("loads optional monitor features through dynamic bundle edges", async () => {
        const { eagerInputs, dynamicInputs } = await bundleInputs("src/server/monitor-check.ts");

        for (const input of lazyMonitorInputs) {
            expect(eagerInputs).not.toContain(input);
        }
        expect(dynamicInputs).toEqual(expect.arrayContaining(lazyMonitorInputs));
    });

    test("keeps core HTTP monitor behavior behind its runtime boundary", async () => {
        const { eagerInputs, dynamicInputs } = await bundleInputs("src/server/monitor-check.ts");

        for (const input of lazyCoreHttpMonitorInputs) {
            expect(eagerInputs).not.toContain(input);
        }
        expect(eagerInputs).toEqual(expect.arrayContaining(sharedCoreHttpInputs));
        expect(dynamicInputs).toEqual(expect.arrayContaining(lazyCoreHttpMonitorInputs));
    });

    test("loads optional startup integrations through dynamic bundle edges", async () => {
        await expectDynamicDependency("src/server/notifications/vapid-keys.ts", "web-push");
        await expectDynamicDependency(
            "src/server/socket-handlers/cloudflared-socket-handler.ts",
            "node-cloudflared-tunnel"
        );
        await expectDynamicDependency("src/server/domain-expiry.ts", "tldts");
        await expectDynamicDependency("src/db/schema/upgrades/001-upstream-baseline.ts", "tldts");
    });
});
