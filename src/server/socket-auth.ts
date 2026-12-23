export function checkLogin(socket) {
    if (!socket.userID) {
        throw new Error("You are not logged in.");
    }
}

/** Refuses to continue if the socket logged out or changed its account since `userID` was read from it. */
export function checkSameLogin(socket: { userID: number | null }, userID: number | null) {
    if (socket.userID !== userID) {
        throw new Error("You are not logged in.");
    }
}

/** Like `checkSameLogin`, but also refuses a closed connection. A logout in another tab closes it. */
export function checkSameClient(socket: { userID: number | null; connected: boolean }, userID: number | null) {
    checkSameLogin(socket, userID);
    if (!socket.connected) {
        throw new Error("You are not logged in.");
    }
}
