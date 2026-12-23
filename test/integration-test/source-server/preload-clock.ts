const { now: realNow } = Date;
const offset = Date.parse(process.env.TEST_CLOCK ?? "") - realNow();
const now = () => realNow() + offset;
const construct: (target: DateConstructor, args: Array<unknown>) => Date = Reflect.construct;

/** The clock runs as usual, but starts at the time in TEST_CLOCK. */
Date.now = now;
globalThis.Date = new Proxy(Date, {
    construct: (target, args) => construct(target, args.length === 0 ? [now()] : args),
});
