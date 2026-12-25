const startedAt = Date.now();

/** Freezes the time for the whole server, so that no rate-limit token comes back during a test. */
Date.now = () => startedAt;
const nanosAtStart = process.hrtime.bigint();
process.hrtime.bigint = () => nanosAtStart;
