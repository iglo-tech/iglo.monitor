/** Reads the payload of a JWT from the server, without a check of the signature. */
export default function jwtDecode(token: string): { username?: string } {
    const [, payload] = token.split(".");
    if (payload === undefined) {
        throw new Error("Invalid token");
    }
    // `atob` returns one character per byte, and other letters than ASCII have several bytes.
    const binary = atob(payload.replaceAll("-", "+").replaceAll("_", "/"));
    const bytes = Uint8Array.from(binary, (byte) => byte.charCodeAt(0));
    return JSON.parse(new TextDecoder().decode(bytes));
}
