"use strict";

/**
 * Base model for SQLite store models.
 * Kept in its own module so model classes can import it without creating
 * a circular dependency with the store.
 */
class SQLiteModel {
    declare id?: number;
    [property: string]: unknown;

    import(data: unknown) {
        if (!data || typeof data !== "object") {
            return this;
        }

        for (const [key, value] of Object.entries(data)) {
            if (typeof value !== "function") {
                (this as SQLiteModel)[key] = value;
            }
        }
        return this;
    }

    export() {
        const result: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(this)) {
            if (!key.startsWith("__") && typeof value !== "function") {
                result[key] = value;
            }
        }
        return result;
    }

    toJSON(...options: Array<unknown>): unknown;
    toJSON() {
        return this.export();
    }
}

/** A model loaded from or saved to the database, so its id is set. */
export type StoredModel<Model extends SQLiteModel = SQLiteModel> = Model & { id: number };

export { SQLiteModel };
