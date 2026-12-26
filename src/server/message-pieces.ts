import { MAX_FRAME_LENGTH, MAX_MESSAGE_LENGTH, PIECE } from "@/util/message-limit";

/** In milliseconds. */
const MAX_TIME_BETWEEN_PIECES = 60_000;

export const isPiece = (message: string | Buffer): message is Buffer =>
    typeof message !== "string" && (message[0] === PIECE.last || message[0] === PIECE.more);

/** The message of a logged-in client that arrives in pieces. There is at most one at a time. */
export class MessagePieces {
    #pieces: Array<Buffer> = [];
    #length = 0;
    #userID: number | null = null;
    #lastAt = 0;

    get isOpen() {
        return this.#pieces.length > 0;
    }

    /** Whether the piece may be added. All pieces have to come from the same account, and all but the last are full. */
    accepts(piece: Buffer, userID: number | null) {
        const isWhole = piece[0] === PIECE.last || piece.length === MAX_FRAME_LENGTH;
        const isSameUser = !this.isOpen || this.#userID === userID;
        return isWhole && isSameUser && this.#length + piece.length - 1 <= MAX_MESSAGE_LENGTH;
    }

    /** Returns the text of the message with its last piece. The caller gives the time in milliseconds. */
    add(piece: Buffer, userID: number | null, now: number) {
        this.#pieces.push(piece.subarray(1));
        this.#length += piece.length - 1;
        this.#userID = userID;
        this.#lastAt = now;
        if (piece[0] === PIECE.more) {
            return undefined;
        }
        const text = Buffer.concat(this.#pieces).toString();
        this.clear();
        return text;
    }

    /** Whether the next piece is overdue. */
    isStale(now: number) {
        return this.isOpen && now - this.#lastAt > MAX_TIME_BETWEEN_PIECES;
    }

    clear() {
        this.#pieces = [];
        this.#length = 0;
    }
}
