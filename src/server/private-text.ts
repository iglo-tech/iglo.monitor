// A shorter run of the same characters is often a common word, and a longer one is rarely a coincidence.
const RUN = 10;
// Shorter values are parts of ordinary words and numbers, so they would hide almost every message.
const MIN_LENGTH = 4;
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
const compact = (text: string) => withoutSpaces(decode(text)).toLowerCase();

/** The text behind each part that can be base64, for every position where an encoded value can start. */
const decodeBase64 = (text: string) =>
    Array.from(text.matchAll(/[\w+/-]{6,}/g)).flatMap(([part]) =>
        [0, 1, 2, 3].map((start) => Buffer.from(part.slice(start), "base64").toString())
    );

const looksRandom = (text: string) =>
    text.length >= 6 && (/[a-z].*\d|\d.*[a-z]/i.test(text) || /[a-z][A-Z]/.test(text) || /^\d+$/.test(text));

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

const ADDRESS = /^(?:([a-z][\w+.-]*):\/\/)?([^/?#]*)([^]*)$/i;

const isWordIn = (word: string, content: string) =>
    content.split(word).some((before, index, parts) => {
        const after = parts[index + 1];
        return after !== undefined && !/[\p{L}\d]$/u.test(before) && !/^[\p{L}\d]/u.test(after);
    });

/** Texts that must not appear in a message, whatever encodes them. */
export class PrivateText {
    readonly #runs = new Set<string>();
    readonly #anywhere = new Set<string>();
    readonly #words = new Set<string>();

    #addPart(text: string) {
        const value = compact(text);
        if (value.length >= MIN_LENGTH && value.length < RUN) {
            (looksRandom(text) ? this.#anywhere : this.#words).add(value);
        }
    }

    /** All parts of an address but its host, which a message may name. */
    #addAddress(address: string) {
        const [, scheme, authority = "", rest = ""] = ADDRESS.exec(address) ?? [];
        const at = authority.lastIndexOf("@");
        const isAddress = scheme !== undefined || rest !== "" || (at !== -1 && authority.includes(":"));
        if (!isAddress) {
            this.addText(address);
            return;
        }
        if (at !== -1) {
            authority
                .slice(0, at)
                .split(":")
                .forEach((part) => this.#addPart(part));
            this.addText(authority.slice(0, at));
        }
        if (scheme !== undefined && !/^(https?|wss?)$/i.test(scheme)) {
            this.#addPart(authority.slice(at + 1));
            this.addText(authority.slice(at + 1));
        }
        const [path = "", query = ""] = rest.split(/[?#]([^]*)/);
        this.addText(rest);
        this.#addPart(path);
        path.split("/")
            .filter((segment) => segment.length >= 8 || looksRandom(segment))
            .forEach((segment) => this.#addPart(segment));
        query.split(/[&#]/).forEach((pair) => this.#addPart(pair.slice(pair.indexOf("=") + 1)));
    }

    /** Text of which no longer piece may appear. */
    addText(text: string) {
        const value = compact(text);
        if (value.length >= RUN) {
            this.#runs.add(value);
        }
        for (const [word] of decode(text).matchAll(/[\p{L}\d_-]+/gu)) {
            if (looksRandom(word)) {
                this.#addPart(word);
            }
        }
    }

    /** A setting and everything in it. Its name decides whether a short word counts. */
    addSetting(value: unknown, name = "", isPrivate = false) {
        if (!isPrivate && CHOICE_NAME.test(name)) {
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
            for (const part of text.split(/[\s,]+/)) {
                this.#addAddress(part);
                if (counts) {
                    this.#addPart(part);
                }
            }
            // Without the addresses, whose hosts a message may name.
            this.addText(text.replaceAll(/[a-z][\w+.-]*:\/\/\S*|\S+[/?]\S*/gi, " "));
            if (counts) {
                this.#addPart(text);
            }
        }
    }

    /** An address of which the host is private as well. */
    addPrivateAddress(address: string) {
        this.addText(address);
        this.#addAddress(address);
        const [, , authority = ""] = ADDRESS.exec(address) ?? [];
        this.#addPart(authority.replace(/:\d+$/, ""));
    }

    #isPlainlyIn(text: string) {
        const decoded = decode(text).toLowerCase();
        const value = compact(text);
        const runs = Array.from(this.#runs);
        for (let start = 0; start + RUN <= value.length; start++) {
            const run = value.slice(start, start + RUN);
            if (runs.some((candidate) => candidate.includes(run))) {
                return true;
            }
        }
        return (
            Array.from(this.#anywhere).some((part) => value.includes(part)) ||
            Array.from(this.#words).some((word) => isWordIn(word, decoded) || isWordIn(word, value))
        );
    }

    /** Whether the text has a private text in it. Meant for short texts: the work grows with the length. */
    isIn(text: string) {
        const decoded = decode(text);
        return [text, ...decodeBase64(decoded), ...decodeBase64(withoutSpaces(decoded))].some((form) =>
            this.#isPlainlyIn(form)
        );
    }
}
