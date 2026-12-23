const startedAt = Date.now();

/** Freezes `Date.now` for the whole server, so that no rate-limit token comes back during a test. */
Date.now = () => startedAt;
