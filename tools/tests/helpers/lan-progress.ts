import { LanNetwork } from "../../../src/worker/net/lan-network";
import { anyProgress, progress } from "./progress-wait";
import { relayTraffic } from "../../../packages/lan/test/relay-traffic";
export { relayTraffic };

const installed = Symbol.for("bottleship.test.lanDeliveries");
const proto = LanNetwork.prototype as LanNetwork & { [installed]?: { frames: number } };
if (!proto[installed]) {
    const counter = { frames: 0 }, receive = proto.receiveFrame;
    proto[installed] = counter;
    // Observation only: count and forward, so a wait can tell delivery work from a stall.
    proto.receiveFrame = function (this: LanNetwork, ...args: Parameters<LanNetwork["receiveFrame"]>) {
        counter.frames++;
        return receive.apply(this, args);
    };
}
const counter = proto[installed]!;

/** Frames handed to any LanNetwork in this realm, delivered or dropped. */
export const lanDeliveries = progress("LanNetwork frames received", () => counter.frames);

/** Relay packets plus local LanNetwork deliveries: the default progress of a LAN test. */
export const lanTraffic = anyProgress(relayTraffic, lanDeliveries);
