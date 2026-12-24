# Monitor lifecycle service: cost of a start, a pause and a shutdown (#112)

What moving the start, pause and stop of monitors into the Effect service `MonitorLifecycle` costs.

Before is `98f3a74d`, after is that commit with the service. Both are compiled binaries for Linux x64. The control is
the "before" binary under a second name, so its difference is noise. Six alternating rounds on a shared 12-core host,
load 11 to 21. Each round uses a new database with 200 HTTP monitors and a local target. One client sends all 200
commands at once. A resume ends when the first check of every monitor is stored.

Median, with the lowest and highest round:

| 200 monitors             | Before           | Control          | After            |
| ------------------------ | ---------------- | ---------------- | ---------------- |
| First resume, time (ms)  | 318 (286–542)    | 310 (280–460)    | 347 (311–453)    |
| First resume, CPU (ms)   | 270 (250–370)    | 255 (230–370)    | 280 (250–370)    |
| Pause, time (ms)         | 82 (79–93)       | 80 (73–114)      | 90 (82–132)      |
| Pause, CPU (ms)          | 80 (70–90)       | 70 (70–120)      | 90 (80–120)      |
| Second resume, time (ms) | 240 (225–250)    | 244 (219–303)    | 257 (229–445)    |
| Second resume, CPU (ms)  | 210 (200–230)    | 205 (190–250)    | 225 (200–360)    |
| Shutdown, time (ms)      | 2016 (2011–2022) | 2015 (2011–2020) | 2017 (2013–2019) |
| Shutdown, CPU (ms)       | 20 (10–20)       | 15 (10–20)       | 15 (10–20)       |

- A pause or a resume costs roughly 0.05 to 0.1 ms more per monitor. The ranges overlap, so the exact value is uncertain.
- The shutdown did not change. 2 s of it are a fixed wait.
- The check loop is still the old one, so scheduler lag, memory with 50 monitors and the cost of a check were not
  measured again. They belong to the change that rewrites the loop.
- A server start with 200 active monitors was not timed: it waits 300 to 1000 ms between two monitors on purpose.
