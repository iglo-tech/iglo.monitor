// oxlint-disable-next-line iglo/no-global-state -- Stays: the compiled entry sets it once, before any runtime exists.
let embeddedWebAssets: Record<string, string> = {};

function registerEmbeddedAssets(assets: Record<string, string>) {
    embeddedWebAssets = assets;
}

function hasEmbeddedAsset(webPath: string) {
    return Object.hasOwn(embeddedWebAssets, webPath);
}

function getEmbeddedAssetRef(webPath: string) {
    return embeddedWebAssets[webPath];
}

async function readEmbeddedAsset(webPath: string) {
    const ref = getEmbeddedAssetRef(webPath);
    if (!ref) {
        return null;
    }

    const file = Bun.file(ref);
    if (!(await file.exists())) {
        return null;
    }

    return file;
}

export { getEmbeddedAssetRef, hasEmbeddedAsset, readEmbeddedAsset, registerEmbeddedAssets };
