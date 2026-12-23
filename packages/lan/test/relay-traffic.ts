import type { LanServer } from "../src/server";

let packets = 0;
const watched = new WeakSet<LanServer>();

/** engine.io packets in either direction on every watched server: the relay's own progress. */
export const relayTraffic = { name: "relay packets", sample: () => packets };

export function watchRelayTraffic<T extends LanServer>(server: T): T {
    if (watched.has(server)) return server;
    watched.add(server);
    server.io.engine.on("connection", connection => {
        connection.on("packet", () => { packets++; });
        connection.on("packetCreate", () => { packets++; });
    });
    return server;
}
