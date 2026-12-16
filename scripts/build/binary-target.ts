const compilers = new Map([
    ["bun-linux-x64", "bun-linux-x64"],
    ["bun-linux-arm64", "bun-linux-aarch64"],
    ["bun-linux-x64-musl", "bun-linux-x64-musl"],
]);

export function nativeCompiler(host: string, target: string): string {
    const compiler = compilers.get(target);
    if (!compiler) {
        throw new Error(`Unsupported production target ${target}. Choose ${[...compilers.keys()].join(", ")}.`);
    }
    if (target !== host) {
        throw new Error(`Bun AOT requires a native build. Requested ${target} on ${host}.`);
    }
    return compiler;
}
