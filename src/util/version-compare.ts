function parseVersion(version: string) {
    const str = String(version);
    const prereleaseIndex = str.indexOf("-");
    const main = prereleaseIndex === -1 ? str : str.slice(0, prereleaseIndex);
    const prerelease = prereleaseIndex === -1 ? null : str.slice(prereleaseIndex + 1);

    return {
        parts: main.split(".").map((part) => Number.parseInt(part, 10) || 0),
        prerelease,
    };
}

function compareValues(a: string, b: string) {
    const left = parseVersion(a);
    const right = parseVersion(b);
    const length = Math.max(left.parts.length, right.parts.length);

    for (let i = 0; i < length; i++) {
        const leftPart = left.parts[i] || 0;
        const rightPart = right.parts[i] || 0;
        if (leftPart > rightPart) {
            return 1;
        }
        if (leftPart < rightPart) {
            return -1;
        }
    }

    if (!left.prerelease && !right.prerelease) {
        return 0;
    }

    if (!left.prerelease) {
        return 1;
    }

    if (!right.prerelease) {
        return -1;
    }

    if (left.prerelease < right.prerelease) {
        return -1;
    }

    if (left.prerelease > right.prerelease) {
        return 1;
    }

    return 0;
}

/** Compares two versions with `>`, `<`, `=` or `==`. */
function compare(a: string, b: string, operator: string) {
    const result = compareValues(a, b);
    switch (operator) {
        case ">":
            return result > 0;
        case "<":
            return result < 0;
        case "=":
        case "==":
            return result === 0;
        default:
            throw new Error(`Unsupported comparison operator: ${operator}`);
    }
}

export { compare };
