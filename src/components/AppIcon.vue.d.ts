import type { DefineComponent } from "vue";

declare const AppIcon: DefineComponent<{
    icon: string;
    size?: string;
    spin?: boolean;
    fixedWidth?: boolean;
    title?: string;
    ariaHidden?: boolean | string;
    ariaLabel?: string;
}>;
export default AppIcon;
