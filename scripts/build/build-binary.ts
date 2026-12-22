#!/usr/bin/env bun
import path from "path";
import { $ } from "bun";
import { nativeCompiler } from "./binary-target";

const projectRoot = path.resolve(import.meta.dirname, "../..");
const outfileArg = process.argv.find((arg) => arg.startsWith("--outfile="))?.slice("--outfile=".length);
const outfile = outfileArg ? path.resolve(projectRoot, outfileArg) : path.join(projectRoot, "iglo.monitor");

process.chdir(projectRoot);

const platform = process.platform;
const arch = process.arch;
const musl =
    platform === "linux" && !("glibcVersionRuntime" in (process.report.getReport() as { header: object }).header);
const suffix = musl ? "-musl" : "";
const host = `bun-${platform}-${arch}${suffix}`;
const target = process.argv.find((arg) => arg.startsWith("--target="))?.slice("--target=".length) ?? host;
const packageName = nativeCompiler(host, target);

// Keep the machine-code compiler isolated from the stable Bun used for the app and frontend.
const compilerDir = path.join(import.meta.dirname, "compiler");
const compiler = path.join(compilerDir, "node_modules", "@oven", packageName, "bin", "bun");
await $`bun install --cwd ${compilerDir} --frozen-lockfile --ignore-scripts`;
const revision = (await $`${compiler} --revision`.text()).trim();
if (revision !== "1.4.6-canary.1+eb0ed8adb") {
    throw new Error(`Unexpected Bun AOT compiler revision: ${revision}`);
}

console.log("Generating kuma.db template...");
await $`bun scripts/build/generate-kuma-db.ts`;

console.log("Building frontend...");
await $`bun run build:frontend`;

console.log("Generating embedded asset entry...");
await $`bun scripts/build/generate-embedded-assets.ts`;

console.log(`Compiling ${target} with Bun ${revision} --compile --aot...`);
await $`${compiler} build --compile --aot --target=${target} --outfile ${outfile} --format=esm --splitting --external 'chromium-bidi/*' --external deasync --define 'process.env.NODE_ENV="production"' --asset src/server/assets/push-examples --minify --sourcemap=linked out/embedded-assets-entry.ts`;
