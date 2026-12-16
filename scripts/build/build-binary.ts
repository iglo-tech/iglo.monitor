#!/usr/bin/env bun
import path from "path";
import { $ } from "bun";

const projectRoot = path.resolve(import.meta.dirname, "../..");
const outfileArg = process.argv.find((arg) => arg.startsWith("--outfile="))?.slice("--outfile=".length);
const outfile = outfileArg ? path.resolve(projectRoot, outfileArg) : path.join(projectRoot, "iglo.monitor");

process.chdir(projectRoot);

const platform = process.platform === "win32" ? "windows" : process.platform;
const arch = process.arch;
const musl =
    platform === "linux" && !("glibcVersionRuntime" in (process.report.getReport() as { header: object }).header);
const suffix = musl ? "-musl" : "";
const host = `bun-${platform}-${arch}${suffix}`;
const target = process.argv.find((arg) => arg.startsWith("--target="))?.slice("--target=".length) ?? host;
if (target !== host) {
    throw new Error(`Bun AOT requires a native build. Requested ${target} on ${host}.`);
}

// Keep the machine-code compiler isolated from the stable Bun used for the app and frontend.
const compilerDir = path.join(import.meta.dirname, "compiler");
const packageName = `bun-${platform}-${arch === "arm64" ? "aarch64" : arch}${suffix}`;
const compiler = path.join(
    compilerDir,
    "node_modules",
    "@oven",
    packageName,
    "bin",
    platform === "windows" ? "bun.exe" : "bun"
);
await $`bun install --cwd ${compilerDir} --frozen-lockfile --ignore-scripts`;
const revision = (await $`${compiler} --revision`.text()).trim();
if (revision !== "1.4.6-canary.1+eb0ed8adb") {
    throw new Error(`Unexpected Bun AOT compiler revision: ${revision}`);
}

console.log("Generating kuma.db template...");
await $`bun scripts/build/generate-kuma-db.ts`;

console.log("Building frontend...");
await $`bun run build:frontend`;

console.log(`Compiling ${target} with Bun ${revision} --compile --aot...`);
await $`${compiler} build --compile --aot --target=${target} --outfile ${outfile} --format=esm --splitting --external 'chromium-bidi/*' --external deasync --define 'process.env.NODE_ENV="production"' --asset src/server/assets/push-examples --minify --sourcemap=linked src/server/server.ts`;
