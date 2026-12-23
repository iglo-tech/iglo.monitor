import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { errorMessage } from "@/server/services/error-message";

export class SettingsError extends Schema.TaggedError<SettingsError>()("SettingsError", {
    message: Schema.String,
    cause: Schema.Defect(),
}) {}

/** Parsed JSON, or the raw text when it is not JSON. */
type StoredValue = Schema.Json | undefined;

interface PromiseSettings {
    get(key: string): Promise<StoredValue>;
    set(key: string, value: StoredValue, type: string): Promise<void>;
}

const toSettingsError = (cause: unknown) => new SettingsError({ message: errorMessage(cause), cause });

/** The `setting` table. The caller names the shape it expects, because the stored values are not validated. */
export class SettingsStore extends Context.Service<
    SettingsStore,
    {
        get<A, I>(key: string, schema: Schema.Codec<A, I>): Effect.Effect<A, SettingsError | Schema.SchemaError>;
        set(key: string, value: StoredValue, type: string): Effect.Effect<void, SettingsError>;
    }
>()("iglo.monitor/services/SettingsStore") {
    /** Interop with the Promise-based `Settings` class until #111 replaces it. */
    static readonly layerFromSettings = (settings: PromiseSettings) =>
        Layer.succeed(SettingsStore, {
            get: (key, schema) =>
                Effect.tryPromise({ try: () => settings.get(key), catch: toSettingsError }).pipe(
                    Effect.flatMap(Schema.decodeUnknownEffect(schema))
                ),
            set: (key, value, type) =>
                Effect.tryPromise({ try: () => settings.set(key, value, type), catch: toSettingsError }),
        });
}
