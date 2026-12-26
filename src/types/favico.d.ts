declare module "favico.js" {
    /** Draws a number on the favicon of the page. */
    export default class Favico {
        constructor(options: { animation: "none" });
        /** `0` removes the badge. */
        badge(count: number): void;
    }
}
