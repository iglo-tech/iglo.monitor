/**
 * CPU time per operation (user and system, all threads of this process) of several variants in one process.
 * Pass the baseline twice: the difference between the two is the noise. Import it from a script of your own:
 *
 *     await compareCpu({ main: before, control: before, branch: after, nothing: () => {} });
 */
type Operation = () => Promise<void> | void;

interface CpuOptions {
    /** Calls per round without a pause. */
    dense?: number;
    /** Calls per round with a pause of 1 ms before each, as in a server that is mostly idle. */
    paced?: number;
    rounds?: number;
}

const WARMUP_ROUNDS = 5;

function cpuMicroseconds() {
    const { user, system } = process.cpuUsage();
    return user + system;
}

function quantile(values: Array<number>, share: number) {
    const sorted = values.slice().sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length * share)].toFixed(1);
}

async function measure(operation: Operation, calls: number, pauseMs: number) {
    const before = cpuMicroseconds();
    for (let call = 0; call < calls; call++) {
        if (pauseMs > 0) {
            await Bun.sleep(pauseMs);
        }
        await operation();
    }
    return (cpuMicroseconds() - before) / calls;
}

export async function compareCpu(
    variants: Record<string, Operation>,
    { dense = 4000, paced = 300, rounds = 24 }: CpuOptions = {}
) {
    const entries = Object.entries(variants);
    const modes = [
        { mode: "dense", calls: dense, pauseMs: 0 },
        { mode: "paced", calls: paced, pauseMs: 1 },
    ];
    for (const { mode, calls, pauseMs } of modes) {
        const results = new Map(entries.map(([name]): [string, Array<number>] => [name, []]));
        for (let round = 0; round < WARMUP_ROUNDS + rounds; round++) {
            const shift = round % entries.length;
            const order = [...entries.slice(shift), ...entries.slice(0, shift)];
            if (round % 2 === 1) {
                order.reverse();
            }
            for (const [name, operation] of order) {
                const cost = await measure(operation, calls, pauseMs);
                if (round >= WARMUP_ROUNDS) {
                    results.get(name)?.push(cost);
                }
            }
        }
        for (const [name, costs] of results) {
            console.log(`${mode}\t${name}\tp10 ${quantile(costs, 0.1)} µs\tp50 ${quantile(costs, 0.5)} µs`);
        }
    }
}
