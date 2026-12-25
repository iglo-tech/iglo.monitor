/** An error whose message is a translation key of `src/lang/en.json`. */
class TranslatableError extends Error {
    readonly msgi18n = true;

    constructor(key: string) {
        super(key);
        Error.captureStackTrace(this, this.constructor);
    }
}
export default TranslatableError;
