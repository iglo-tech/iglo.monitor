/** Reads the payload of a JWT from the server, without a check of the signature. */
export default function jwtDecode(token: string): { username?: string } {
    const [, payload] = token.split(".");
    if (payload === undefined) {
        throw new Error("Invalid token");
    }
    // `atob` returns one character per byte, and other letters than ASCII have several bytes.
    const binary = atob(payload.replaceAll("-", "+").replaceAll("_", "/"));
    const bytes = Uint8Array.from(binary, (byte) => byte.charCodeAt(0));
    // oxlint-disable-next-line typescript/no-unsafe-return -- The server made the token, and callers accept a missing name.
    return JSON.parse(new TextDecoder().decode(bytes));
}
