import * as Layer from "effect/Layer";
import * as ManagedRuntime from "effect/ManagedRuntime";
import { repositories } from "@/server/app-runtime";
import { Sqlite } from "@/server/services/sqlite";
import type { SQLiteStore } from "@/server/sqlite-store";

/** The repositories of a server without its runtime. Dispose of them before the store closes. */
export const makeRepositories = (store: SQLiteStore) =>
    ManagedRuntime.make(repositories.pipe(Layer.provideMerge(Sqlite.layerFromStore(store))));
