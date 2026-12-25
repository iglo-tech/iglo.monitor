// oxlint-disable-next-line iglo/no-global-state -- Stays: the compiled entry sets it once, before any runtime exists.
let embeddedWebAssets: Readonly<Record<string, string>> = {};

export function registerEmbeddedAssets(assets: Readonly<Record<string, string>>) {
    embeddedWebAssets = assets;
}

/** The path of each embedded file by its name in `dist/`. Only the service `FrontendFiles` reads them. */
export const embeddedAssets = () => new Map(Object.entries(embeddedWebAssets));
