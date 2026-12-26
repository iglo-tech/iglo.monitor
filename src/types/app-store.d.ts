import type { ComponentPublicInstance } from "@vue/runtime-core";
import type { ComponentCustomProperties as PackageProperties } from "vue";
import type { AppStore, RootStore } from "@/mixins/appStore";

declare module "@vue/runtime-core" {
    /**
     * `main.ts` gives these to every component. TypeScript applies only one of the packages that extend `vue`, Pinia, so
     * the properties of the others, such as `$t`, are added here again.
     */
    interface ComponentCustomProperties extends PackageProperties {
        readonly appStore: AppStore;
        readonly $root: ComponentPublicInstance & RootStore & { readonly appName: string };
    }
}
