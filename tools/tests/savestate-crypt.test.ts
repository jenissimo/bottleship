import { expect, test } from "bun:test";
import "../../src/worker/modules/advapi32";
import { CaptureRefusal, newObjectGraph, restoreObjectGraph } from "../../src/worker/savestate/object-codecs";
import { throughCodec } from "./helpers/d3d9-savestate-rig";

const CALG_MD5 = 0x8003;

const again = (obj: unknown): Record<string, any> => {
    const graph = newObjectGraph();
    const ref = graph.ref(obj, "kernel");
    return restoreObjectGraph(throughCodec(graph.objects as never) as never).object(ref) as Record<string, any>;
};
const hash = (more: object) => ({ kind: "crypt_hash", prov: 0x30, algId: CALG_MD5, key: 0, flags: 0, bytesHashed: 0, hasher: null, finalDigest: null, ...more });

test("a provider and a key are in a saved session", () => {
    const provider = { kind: "crypt_prov", container: "", provider: "Enhanced", provType: 1, flags: 0xf0000000 };
    const key = { kind: "crypt_key", prov: 0x30, importedFrom: 0, flags: 1, dataLen: 84 };
    expect(again(provider)).toEqual(provider);
    expect(again(key)).toEqual(key);
});

test("a hash without data goes on, and a finished one keeps its result", () => {
    const { hasher } = again(hash({}));
    expect(Buffer.from(hasher.digest()).toString("hex")).toBe("d41d8cd98f00b204e9800998ecf8427e");
    const finalDigest = Uint8Array.from({ length: 16 }, (_, i) => i);
    const finished = again(hash({ bytesHashed: 3, hasher, finalDigest }));
    expect(finished.finalDigest).toEqual(finalDigest);
    expect(finished.hasher.size).toBe(16);
});

test("a hash with half of its data is refused by name", () => {
    expect(() => newObjectGraph().ref(hash({ bytesHashed: 3, hasher: { size: 16 } }), "kernel")).toThrow(CaptureRefusal);
});
