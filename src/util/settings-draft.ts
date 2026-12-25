type Json = string | number | boolean | null | Array<Json> | { [key: string]: Json };
export type Settings = Record<string, Json | undefined>;

interface Save {
    number: number;
    changed: Settings;
}

/**
 * Finds out what a settings page has to save, while other tabs change settings too and replies can be late or lost.
 *
 * The baseline is what the server has stored as far as the page knows, each value as JSON. A successful save and a load
 * change it. A setting counts as edited if it differs from the baseline, or if a save that sent it has no answer yet,
 * because the page does not know then what is stored.
 */
export class SettingsDraft {
    private baseline = new Map<string, string | undefined>();
    /** The saves without an answer, by setting. */
    private readonly unanswered = new Map<string, Set<number>>();
    /** The newest successful save, by setting. */
    private readonly confirmed = new Map<string, number>();
    private saves = 0;
    private loads = 0;

    /** @param buttons Settings that a button changes. They are no entries of the user to keep after a refusal. */
    constructor(private readonly buttons: ReadonlyArray<string> = []) {}

    private isUnanswered(key: string) {
        return (this.unanswered.get(key)?.size ?? 0) > 0;
    }

    private isEdited(key: string, value: Json | undefined) {
        return this.isUnanswered(key) || JSON.stringify(value) !== this.baseline.get(key);
    }

    beginSave(settings: Settings): Save {
        const number = ++this.saves;
        const changed = Object.fromEntries(
            Object.entries(settings)
                .filter(([key, value]) => value !== undefined && this.isEdited(key, value))
                // The page can change a list in place before the save is sent or answered.
                .map(([key, value]) => [key, Array.isArray(value) ? [...value] : value])
        );
        for (const key of Object.keys(changed)) {
            this.unanswered.set(key, (this.unanswered.get(key) ?? new Set()).add(number));
        }
        return { number, changed };
    }

    endSave({ number, changed }: Save, isStored: boolean) {
        for (const [key, value] of Object.entries(changed)) {
            const unanswered = this.unanswered.get(key);
            unanswered?.delete(number);
            if (isStored && number > (this.confirmed.get(key) ?? 0)) {
                this.confirmed.set(key, number);
                this.baseline.set(key, JSON.stringify(value));
                // What an older save has stored is replaced, also if its answer is lost.
                for (const older of unanswered ?? []) {
                    if (older < number) {
                        unanswered?.delete(older);
                    }
                }
            }
        }
    }

    beginLoad() {
        return ++this.loads;
    }

    /** Returns what the page shows after a load: the entries of the user, and else what is stored. */
    endLoad(load: number, stored: Settings, shown: Settings) {
        if (load !== this.loads) {
            return shown;
        }
        const edits = Object.entries(shown).filter(([key, value]) =>
            this.buttons.includes(key) ? this.isUnanswered(key) : this.isEdited(key, value)
        );
        this.baseline = new Map(Object.entries(stored).map(([key, value]) => [key, JSON.stringify(value)]));
        return { ...stored, ...Object.fromEntries(edits) };
    }
}
