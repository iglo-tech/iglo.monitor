/** Refuses a text, a number or a list. Without this check they are saved as a form without values. */
export function checkForm(form: unknown) {
    if (typeof form !== "object" || form === null || Array.isArray(form)) {
        throw new Error("The form must be an object");
    }
}
