/** For Bun's type check, which does not read Vue files. `vue-tsc` uses the files themselves. */
declare module "*.vue" {
    import type { DefineComponent } from "vue";

    const component: DefineComponent;
    export default component;
}
