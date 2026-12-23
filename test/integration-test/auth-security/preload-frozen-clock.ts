const startedAt = Date.now();

/** The clock of the rate limits stands still, so no token comes back during a test. */
Date.now = () => startedAt;
