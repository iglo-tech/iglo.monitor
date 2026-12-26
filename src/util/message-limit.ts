/** In bytes, for a whole message. The server closes the connection of a client that sends more. */
export const MAX_MESSAGE_LENGTH = 4 * 1024 * 1024;

/**
 * In bytes, for one frame. A longer message is sent in pieces: binary frames that follow one another without another
 * message between them. Their first byte is one of `PIECE`, the rest is a part of the text in UTF-8. Only the last piece
 * may be shorter than a whole frame.
 */
export const MAX_FRAME_LENGTH = 64 * 1024;

/** No text in JSON starts with one of these bytes. */
export const PIECE = { last: 0, more: 1 } as const;
