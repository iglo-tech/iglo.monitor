interface WorkerEvent extends Event {
    waitUntil(work: Promise<void>): void;
}

interface PushMessage extends WorkerEvent {
    data: { json(): { title: string; body: string } } | null;
}

/** The compiler knows only the global scope of a page. This is what a service worker has instead, as far as it is used. */
declare const self: {
    addEventListener(type: "activate" | "install", listener: (event: WorkerEvent) => void): void;
    addEventListener(type: "push", listener: (event: PushMessage) => void): void;
    skipWaiting(): Promise<void>;
    readonly clients: { claim(): Promise<void> };
    readonly registration: ServiceWorkerRegistration;
    readonly Notification?: typeof Notification;
};

self.addEventListener("install", function (event) {
    void self.skipWaiting();
});

// Clear old caches from vite-plugin-pwa
self.addEventListener("activate", function (event) {
    event.waitUntil(
        (async function () {
            const cacheNames = await caches.keys();
            for (const cacheName of cacheNames) {
                await caches.delete(cacheName);
            }
            await self.clients.claim();
        })()
    );
});

// Receive push notifications
self.addEventListener("push", function (event) {
    if (self.Notification?.permission !== "granted") {
        console.error("Notifications aren't supported or permission not granted!");
        return;
    }

    if (event.data) {
        let message = event.data.json();
        try {
            void self.registration.showNotification(message.title, {
                body: message.body,
            });
        } catch (error) {
            console.error("Failed to show notification:", error);
        }
    }
});
