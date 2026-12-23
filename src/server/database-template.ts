// oxlint-disable-next-line iglo/no-global-state -- Stays: the compiled entry sets it once, before any runtime exists.
let embeddedDatabaseTemplatePath: string | null = null;

function registerDatabaseTemplate(templatePath: string) {
    embeddedDatabaseTemplatePath = templatePath;
}

function getEmbeddedDatabaseTemplatePath() {
    if (!embeddedDatabaseTemplatePath) {
        throw new Error("Compiled database template was not registered.");
    }

    return embeddedDatabaseTemplatePath;
}

export { getEmbeddedDatabaseTemplatePath, registerDatabaseTemplate };
