/** What a translation names. `null` if it is not known. */
type TranslationValues = Readonly<Record<string, string | null>>;

/** Error whose message is a translation key of src/lang/en.json. */
class TranslatableError extends Error {
    readonly msgi18n = true;

    constructor(
        key: string,
        /** The values for the translation. */
        readonly meta: TranslationValues = {}
    ) {
        super(key);
    }
}

export default TranslatableError;
