import * as Effect from "effect/Effect";
import type { ManagedRuntime } from "effect/ManagedRuntime";
import { SettingsStore } from "@/server/services/settings-store";
import type { SettingsError, StoredValue, StoreSteps } from "@/server/services/settings-store";

/** `SettingsStore` for Promise code that is not rewritten yet. It fails with the error of the store. */
export class Settings {
    readonly #runtime: ManagedRuntime<SettingsStore, unknown>;

    constructor(runtime: ManagedRuntime<SettingsStore, unknown>) {
        this.#runtime = runtime;
    }

    #run<A>(use: (settings: SettingsStore["Service"]) => Effect.Effect<A, SettingsError>): Promise<A> {
        return this.#runtime.runPromise(SettingsStore.use(use).pipe(Effect.mapError(({ cause }) => cause)));
    }

    get(key: string): Promise<StoredValue> {
        return this.#run((settings) => settings.read(key));
    }

    set(key: string, value: unknown, type: string | null = null): Promise<void> {
        return this.#run((settings) => settings.set(key, value, type));
    }

    getSettings(type: string): Promise<Record<string, StoredValue>> {
        return this.#run((settings) => settings.readAll(type));
    }

    /** See `SettingsStore.setAll`. */
    setSettings(type: string, values: Readonly<Record<string, StoredValue>>, steps?: StoreSteps): Promise<void> {
        return this.#run((settings) => settings.setAll(type, values, steps));
    }

    /** For a database that was replaced. */
    clearCache(): Promise<void> {
        return this.#run((settings) => settings.forget);
    }
}
