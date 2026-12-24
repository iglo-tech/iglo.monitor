// A shorter run of the same characters is often a common word, and a longer one is rarely a coincidence.
const RUN = 10;
// Shorter values are parts of ordinary words and numbers, so they would hide almost every message.
const MIN_LENGTH = 4;
// More text than this is not compared. Instead, every message counts as private.
const MAX_COMPARED = 50_000;
const PRIVATE_NAME = /token|key|secret|pass|auth|hash|header|login|user|cookie|sid$|^sender$|topic/i;
// One of the options of a list in the UI.
const CHOICE_NAME = /(method|type)$/i;
const ENTITIES = new Map([
    ["amp", "&"],
    ["lt", "<"],
    ["gt", ">"],
    ["quot", '"'],
    ["apos", "'"],
    ["nbsp", " "],
]);

const fromCodePoint = (code: number) => (code <= 0x10_ff_ff ? String.fromCodePoint(code) : "");

function decodePercent(text: string) {
    try {
        return decodeURIComponent(text);
    } catch {
        return Buffer.from(text.replaceAll("%", ""), "hex").toString("latin1");
    }
}

const decodeOnce = (text: string) =>
    text
        .replaceAll(/(?:%[\da-f]{2})+/gi, decodePercent)
        .replaceAll(/&#x([\da-f]{1,6});/gi, (_match, code: string) => fromCodePoint(Number.parseInt(code, 16)))
        .replaceAll(/&#(\d{1,7});/g, (_match, code: string) => fromCodePoint(Number(code)))
        .replaceAll(/&([a-z]+);/gi, (match, name: string) => ENTITIES.get(name.toLowerCase()) ?? match)
        .replaceAll(/\\u([\da-f]{4})/gi, (_match, code: string) => fromCodePoint(Number.parseInt(code, 16)))
        .replaceAll(/\\[nrt]/g, " ")
        .replaceAll(/\\(["'/\\])/g, "$1");

/** Undoes percent-encoding, HTML and JSON escapes, also when they were applied more than once. */
function decode(text: string) {
    let previous = "";
    let result = text;
    for (let round = 0; round < 4 && result !== previous; round++) {
        previous = result;
        result = decodeOnce(result);
    }
    return result.normalize("NFKC");
}

const withoutSpaces = (text: string) => text.replaceAll(/[\s+\u00AD\u200B-\u200D\u2060\uFEFF]+/g, "");

/** The text behind each part that can be base64, for every position where an encoded value can start. */
const decodeBase64 = (text: string) =>
    Array.from(text.matchAll(/[\w+/-]{6,}/g)).flatMap(([part]) =>
        [0, 1, 2, 3].map((start) => Buffer.from(part.slice(start), "base64").toString())
    );
const decodeHex = (text: string) =>
    Array.from(text.matchAll(/[\da-f]{12,}/gi), ([part]) => Buffer.from(part, "hex").toString());

const isMixed = (text: string) => /[a-z]/i.test(text) && /\d/.test(text);
const looksRandom = (text: string) =>
    text.length >= 6 && (isMixed(text) || /[a-z][A-Z]/.test(text) || /^\d+$/.test(text));

// oxlint-disable-next-line quality/no-unknown-returns -- Any JSON is searched for text.
function parseObject(text: string): unknown {
    if (!/^\s*[[{]/.test(text)) {
        return undefined;
    }
    try {
        return JSON.parse(text);
    } catch {
        return undefined;
    }
}

const SEPARATOR = /([\s,"'<>]+)/;
const SCHEME = /[a-z][a-z\d+.-]{0,20}$/i;
const HOST = /^(?:localhost|[\w-]+(?:\.[\w-]+)+|[\w.-]+(?=:\d)|\[[\da-f:.]+\])(?::\d+)?$/i;

/** The parts of an address in a word, or nothing if the word is something else, such as a password with a slash. */
function parseAddress(word: string) {
    const mark = word.indexOf("://");
    const scheme = mark === -1 ? "" : (SCHEME.exec(word.slice(Math.max(0, mark - 21), mark))?.[0] ?? "");
    const address = scheme === "" ? word : word.slice(mark + 3);
    const end = address.search(/[/?#]/);
    const authority = end === -1 ? address : address.slice(0, end);
    const at = authority.lastIndexOf("@");
    const host = authority.slice(at + 1);
    const login = at === -1 ? "" : authority.slice(0, at);
    if (scheme === "" && !(HOST.test(host) && (end !== -1 || login.includes(":")))) {
        return undefined;
    }
    return {
        before: scheme === "" ? "" : word.slice(0, mark - scheme.length),
        scheme,
        isWeb: scheme === "" || /^(https?|wss?)$/i.test(scheme),
        login,
        host,
        rest: end === -1 ? "" : address.slice(end),
    };
}

const isWordIn = (word: string, content: string) =>
    content.split(word).some((before, index, parts) => {
        const after = parts[index + 1];
        return after !== undefined && !/[\p{L}\d]$/u.test(before) && !/^[\p{L}\d]/u.test(after);
    });

/** Texts that must not appear in a message, whatever encodes them. */
export class PrivateText {
    readonly #pieces = new Set<string>();
    readonly #anywhere = new Set<string>();
    readonly #words = new Set<string>();
    #isTooLong = false;

    /** A value that counts as a whole, also when it is short. */
    #addValue(text: string) {
        this.addText(text);
        if (this.#isTooLong) {
            return;
        }
        const value = withoutSpaces(decode(text));
        if (value.length >= MIN_LENGTH && value.length < RUN) {
            (looksRandom(value) ? this.#anywhere : this.#words).add(value.toLowerCase());
            // Without its spaces, a value has no word boundaries in an ordinary sentence.
            this.#words.add(decode(text).trim().toLowerCase());
        }
    }

    /** All parts of an address but its host, which a message may name. */
    #addAddress({ scheme, isWeb, login, host, rest }: NonNullable<ReturnType<typeof parseAddress>>) {
        this.#addValue(login);
        login.split(":").forEach((part) => this.#addValue(part));
        // Without a scheme it can also be a value that only looks like a host.
        if (!isWeb || (scheme === "" && host.split(/[.:]/).some(looksRandom))) {
            this.#addValue(host);
        }
        const [path = "", query = ""] = rest.split(/[?#]([^]*)/);
        this.addText(rest);
        this.#addValue(path);
        path.split("/")
            .filter((segment) => segment.length >= 8 || looksRandom(segment))
            .forEach((segment) => this.#addValue(segment));
        query.split(/[&#]/).forEach((pair) => this.#addValue(pair.slice(pair.indexOf("=") + 1)));
    }

    /** A host and its port, each of them also when it is short, because an error names it as a word of its own. */
    addHost(host: string) {
        this.addSetting(host, "", true);
        for (const [part] of host.startsWith("[") ? [] : decode(host).matchAll(/[^\s,:]+/g)) {
            this.#words.add(part.toLowerCase());
            // An error names a number as the IPv4 address that it stands for.
            const address = URL.parse(`http://${part}`)?.hostname ?? "";
            if (/^\d+(?:\.\d+){3}$/.test(address)) {
                this.#words.add(address);
            }
        }
    }

    /** A value of two or three characters. With a letter and a digit it is hardly ever a word of a message. */
    addShortValue(text: string) {
        const value = withoutSpaces(decode(text));
        if (value.length >= 2 && value.length < MIN_LENGTH && isMixed(value)) {
            this.#words.add(value.toLowerCase());
        }
    }

    /** A login of which no part may appear anywhere, whatever its length. This hides every text with one of them. */
    addLogin(user: string, password: string) {
        const [name, secret] = [user, password].map((part) => part.replaceAll(/(?:%[\da-f]{2})+/gi, decodePercent));
        const header = Buffer.from(`${name}:${secret}`).toString("base64").replaceAll("=", "");
        for (const part of [user, password, name, secret, ...(name || secret ? [header] : [])]) {
            const text = decode(part).toLowerCase();
            // Also as it is, because nothing is left of a part that has only plus signs or spaces.
            for (const value of [withoutSpaces(text), text.replaceAll(/[\s\p{Cc}]+/gu, " ")]) {
                if (value !== "") {
                    this.#anywhere.add(value);
                }
            }
        }
    }

    /** Text of which no longer piece may appear. */
    addText(text: string) {
        // The pieces and not the lengths add up, because one setting comes here as a whole and in parts.
        this.#isTooLong ||= text.length > MAX_COMPARED || this.#pieces.size > MAX_COMPARED;
        if (this.#isTooLong) {
            return;
        }
        const decoded = decode(text);
        const value = withoutSpaces(decoded).toLowerCase();
        for (let start = 0; start + RUN <= value.length; start++) {
            this.#pieces.add(value.slice(start, start + RUN));
        }
        for (const [word] of decoded.matchAll(/[\p{L}\d_-]+/gu)) {
            if (word.length < RUN && looksRandom(word)) {
                this.#anywhere.add(word.toLowerCase());
            }
        }
    }

    /** A setting and everything in it. Its name decides whether a short word counts. */
    addSetting(value: unknown, name = "", isPrivate = false) {
        if (
            !isPrivate &&
            CHOICE_NAME.test(name) &&
            !(typeof value === "string" && value.length >= RUN && isMixed(value))
        ) {
            return;
        }
        const counts = isPrivate || PRIVATE_NAME.test(name);
        if (typeof value === "object" && value !== null) {
            for (const [key, item] of Object.entries(value)) {
                this.addSetting(item, Array.isArray(value) ? name : key, counts);
            }
        } else if (typeof value === "string" || typeof value === "number") {
            const text = String(value).trim();
            const parsed = parseObject(text);
            if (parsed !== undefined) {
                this.addSetting(parsed, name, counts);
            }
            this.#addWords(text, counts);
        }
    }

    #addWords(text: string, counts: boolean) {
        const others = text.split(SEPARATOR).map((word) => {
            const address = parseAddress(word);
            // Without a scheme, a private value can only look like an address.
            if (address && (address.scheme !== "" || !counts)) {
                this.#addAddress(address);
                if (counts && !address.isWeb) {
                    this.#addValue(address.before + address.scheme);
                }
                return `${address.before} `;
            }
            if (counts) {
                this.#addValue(word);
            }
            return word;
        });
        const rest = others.join("");
        if (counts) {
            this.#addValue(rest);
        } else {
            this.addText(rest);
        }
    }

    /** An address of which the host is private as well. */
    addPrivateAddress(address: string) {
        this.addText(address);
        const parts = parseAddress(address);
        if (parts) {
            this.#addAddress(parts);
        }
        this.#addValue((parts?.host ?? address).replace(/:\d+$/, ""));
    }

    #isPlainlyIn(text: string) {
        const decoded = decode(text).toLowerCase();
        const value = withoutSpaces(decoded);
        for (let start = 0; start + RUN <= value.length; start++) {
            if (this.#pieces.has(value.slice(start, start + RUN))) {
                return true;
            }
        }
        return (
            Array.from(this.#anywhere).some((part) => value.includes(part) || decoded.includes(part)) ||
            Array.from(this.#words).some((word) => isWordIn(word, decoded) || isWordIn(word, value))
        );
    }

    /** Whether the text has a private text in it. */
    isIn(text: string) {
        if (this.#isTooLong) {
            return true;
        }
        if (this.#pieces.size + this.#anywhere.size + this.#words.size === 0) {
            return false;
        }
        const decoded = decode(text);
        return [decoded, withoutSpaces(decoded)]
            .flatMap((form) => [form, ...decodeBase64(form), ...decodeHex(form)])
            .some((form) => this.#isPlainlyIn(form));
    }
}
