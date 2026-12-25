import { spyOn } from "bun:test";
import type { SQLiteStore, TransactionBody, TransactionMode } from "@/server/sqlite-store";

/**
 * Makes the calls of the services wait until `release`, as if the database were slow. They then run in their order. Other
 * methods of the store, such as `getRow`, do not wait.
 */
export function holdStore(store: SQLiteStore) {
    const gate = Promise.withResolvers<null>();
    const spies = [
        spyOn(store, "exec").mockImplementation((sql, params) => gate.promise.then(() => store.exec(sql, params))),
        spyOn(store, "getAll").mockImplementation((sql, params) => gate.promise.then(() => store.getAll(sql, params))),
        spyOn(store, "transact").mockImplementation(<Result>(body: TransactionBody<Result>, mode?: TransactionMode) =>
            gate.promise.then(() => store.transact(body, mode))
        ),
    ];
    return {
        release() {
            for (const spy of spies) {
                spy.mockRestore();
            }
            gate.resolve(null);
        },
    };
}
