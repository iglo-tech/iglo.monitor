import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nativeCompiler } from "./binary-target";

const targets = ["linux-arm64", "linux-x64", "linux-x64-musl"];
const assets = targets.map((target) => `iglo.monitor-${target}`);
const workflow = Bun.YAML.parse(await Bun.file(".github/workflows/release.yml").text()) as {
    jobs: {
        build: { strategy: { matrix: { include: { target: string; runner: string; asset_name: string }[] } } };
        release: { steps: { run?: string; uses?: string; with?: { files: string } }[] };
    };
};

test("only native Linux AOT builds have a pinned compiler", async () => {
    const packages = targets.map((target) => {
        const name = `bun-${target}`;
        const compiler = nativeCompiler(name, name);
        expect(compiler).toBe(name.replace("arm64", "aarch64"));
        return `@oven/${compiler}`;
    });
    const manifest = await Bun.file("scripts/build/compiler/package.json").json();
    expect(Object.keys(manifest.optionalDependencies).sort()).toEqual(packages);
    for (const host of [
        "bun-darwin-x64",
        "bun-darwin-arm64",
        "bun-win32-x64",
        "bun-windows-x64",
        "bun-linux-arm64-musl",
    ]) {
        expect(() => nativeCompiler(host, host)).toThrow("Unsupported production target");
    }
    expect(() => nativeCompiler("bun-linux-x64", "bun-linux-arm64")).toThrow("native build");
    expect(() => nativeCompiler("bun-linux-x64", "bun-linux-x64-musl")).toThrow("native build");
});

test("release matrix and publication list match the three Linux assets", () => {
    const { build, release } = workflow.jobs;
    expect([...build.strategy.matrix.include].sort((a, b) => a.target.localeCompare(b.target))).toEqual(
        targets.map((target) => ({
            target: `bun-${target}`,
            runner: target === "linux-arm64" ? "ubuntu-24.04-arm" : "ubuntu-latest",
            asset_name: `iglo.monitor-${target}`,
        }))
    );
    const publish = release.steps.find((step) => step.uses?.startsWith("softprops/action-gh-release@"));
    expect(publish?.with?.files.trim().split("\n").sort()).toEqual(
        [...assets, "checksums-sha256.txt"].map((file) => `release-assets/${file}`).sort()
    );
});

test("checksum step ignores stray files and fails on a missing Linux asset", async () => {
    const command = workflow.jobs.release.steps.find((step) => step.run?.includes("sha256sum"))?.run;
    if (!command) {
        throw new Error("Missing checksum step");
    }
    const cwd = mkdtempSync(join(tmpdir(), "monitor-release-"));
    const directory = join(cwd, "release-assets");
    const run = () => Bun.spawnSync(["bash", "-ec", command], { cwd }).exitCode;
    try {
        mkdirSync(directory);
        for (const file of [...assets, "iglo.monitor-windows-x64.exe", "iglo.monitor-linux-extra"]) {
            await Bun.write(join(directory, file), file);
        }
        expect(run()).toBe(0);
        const checksums = await Bun.file(join(directory, "checksums-sha256.txt")).text();
        expect(checksums.trim().split("\n").sort()).toEqual(
            assets.map((file) => `${new Bun.CryptoHasher("sha256").update(file).digest("hex")}  ${file}`).sort()
        );
        rmSync(join(directory, assets[0]));
        expect(run()).not.toBe(0);
    } finally {
        rmSync(cwd, { recursive: true, force: true });
    }
});
