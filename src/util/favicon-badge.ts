import Favico from "favico.js";

let favicon: Favico | undefined;
let update: ReturnType<typeof setTimeout> | undefined;

/** Shows a number on the favicon, once it has not changed for a second. */
export function updateFaviconBadge(count: number) {
    clearTimeout(update);
    update = setTimeout(() => {
        favicon ??= new Favico({ animation: "none" });
        favicon.badge(count);
    }, 1000);
}
