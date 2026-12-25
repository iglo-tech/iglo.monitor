interface NamedEntry {
    id: number;
    name: string;
}

interface EntryLists {
    dockerHostList: ReadonlyArray<NamedEntry>;
    remoteBrowserList: ReadonlyArray<NamedEntry>;
    proxyList: ReadonlyArray<{ id: number; protocol: string; host: string; port: number }>;
    monitorList: Readonly<Record<string, { id: number; type: string; pathName: string }>>;
}

const namesOf = <Entry extends { id: number }>(entries: ReadonlyArray<Entry>, nameOf: (entry: Entry) => string) =>
    new Map(entries.map((entry) => [entry.id, nameOf(entry)]));

/** The names of the entries that a monitor can use, by the field of the monitor and the ID. */
export function selectableEntries({ dockerHostList, remoteBrowserList, proxyList, monitorList }: EntryLists) {
    const groups = Object.values(monitorList).filter(({ type }) => type === "group");
    return {
        docker_host: namesOf(dockerHostList, ({ name }) => name),
        remote_browser: namesOf(remoteBrowserList, ({ name }) => name),
        proxyId: namesOf(proxyList, ({ protocol, host, port }) => `${host}:${port} (${protocol})`),
        parent: namesOf(groups, ({ pathName }) => pathName),
    };
}

export type SelectableEntries = ReturnType<typeof selectableEntries>;
export type EntryField = keyof SelectableEntries;
type Selection = Partial<Record<EntryField, number | null>>;

/** The entries that a form has seen, with the ones that are there now. */
export const seenEntries = (seen: SelectableEntries | null, now: SelectableEntries): SelectableEntries => ({
    docker_host: new Map([...(seen?.docker_host ?? []), ...now.docker_host]),
    remote_browser: new Map([...(seen?.remote_browser ?? []), ...now.remote_browser]),
    proxyId: new Map([...(seen?.proxyId ?? []), ...now.proxyId]),
    parent: new Map([...(seen?.parent ?? []), ...now.parent]),
});

/**
 * The fields whose selected entry was deleted, with its name. An entry that no list ever had is not one of them,
 * because the server may know it.
 */
export function deletedSelections(selection: Selection, now: SelectableEntries, seen: SelectableEntries) {
    return (["docker_host", "remote_browser", "proxyId", "parent"] as const).flatMap((field) => {
        const id = selection[field];
        const name = typeof id === "number" && !now[field].has(id) ? seen[field].get(id) : undefined;
        return name === undefined ? [] : [{ field, name }];
    });
}
