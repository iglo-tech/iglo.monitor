# Settings store (#111)

What moving the settings into the `SettingsStore` service costs, against `main` at `ebc36b85`. CPU time per operation
(user and system) with Bun 1.5 on Linux x64. The variants take turns in one process, with `main` loaded twice as a
control. The host was busy with other work, so compare the columns and not the absolute numbers.

| Operation                       | `main`  | Control | Service |
| ------------------------------- | ------- | ------- | ------- |
| `get` of a remembered value     | 0.07 µs | 0.07 µs | 1.1 µs  |
| `get` from the database         | 11.6 µs | 11.8 µs | 21 µs   |
| `setSettings` with 20 values \* | 3.3 ms  | 3.4 ms  | 0.4 ms  |

- Medians of 18 rounds with 30,000 and 3,000 operations. The time that the test itself needs to clear the memory, 0.8 µs,
  is taken off the last value of the second row.
- \* From an earlier state of the change, with 12 rounds of 20 operations. It is faster because 20 values are one
  transaction instead of 20.
- `get` costs more because `Settings` starts an effect in the runtime for each call. Code that is rewritten calls the
  service directly. An ordinary check and a push read no setting.
- The executable is 0.2 MB smaller. Idle anonymous memory grows by 56 KiB to 8.8 MiB, where the control
  differs by 14 KiB (medians of 8 rounds of `compiled-pairs.ts startup`, also from that earlier state).
