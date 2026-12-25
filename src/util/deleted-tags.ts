interface ChosenTag {
    /** Missing for a tag that the save creates. */
    id?: number | null | undefined;
    name: string;
}

/** Splits the tags chosen in a form into those that can be saved and the names of those that were deleted meanwhile. */
export function splitDeletedTags<Tag extends ChosenTag>(
    chosen: ReadonlyArray<Tag>,
    stored: ReadonlyArray<{ id: number }>
) {
    const storedIDs = new Set(stored.map(({ id }) => id));
    const isGone = ({ id }: Tag) => typeof id === "number" && !storedIDs.has(id);
    return {
        kept: chosen.filter((tag) => !isGone(tag)),
        goneNames: Array.from(new Set(chosen.flatMap((tag) => (isGone(tag) ? [tag.name] : [])))),
    };
}
