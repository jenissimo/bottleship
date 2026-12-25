import { GuestProcessor } from "./guest-processor";
import type { ProcessorMessage } from "./protocol";

// @transient(set once in a worker that lives as long as its CPU)
let processor: GuestProcessor | undefined;

self.onmessage = ({ data }: MessageEvent<ProcessorMessage>) => {
    if ("start" in data) {
        processor = new GuestProcessor(data.start);
        self.postMessage("ready");
    } else if ("image" in data) {
        processor!.addImage(data.image);
    } else {
        processor!.run(data.run);
    }
};
