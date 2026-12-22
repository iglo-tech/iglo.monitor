const memoryUsage = process.memoryUsage();
const unsafe = Bun.unsafe;
const unsafeMemoryFootprint =
    unsafe && "memoryFootprint" in unsafe && typeof unsafe.memoryFootprint === "function"
        ? unsafe.memoryFootprint()
        : null;

console.log(
    JSON.stringify({
        event: "ready",
        synthetic: {
            processRssBytes: memoryUsage.rss,
            heapUsedBytes: memoryUsage.heapUsed,
            unsafeMemoryFootprintBytes: unsafeMemoryFootprint,
        },
    })
);

setInterval(() => {}, 2 ** 31 - 1);
