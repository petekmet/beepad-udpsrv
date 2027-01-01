import { Device } from "../src/model/device";
import { DeviceLogChunk } from "../src/model/device-log-chunk.entity";
import { decodeLogChunk, onLogChunk, SERVICE_LOG_CHUNK } from "../src/service/event-log-service";

function body(reqId: number, chunk: number, chunks: number, firstSeq: number, events: number): Buffer {
    const b = Buffer.alloc(8 + events * 8);
    b[0] = SERVICE_LOG_CHUNK; b[1] = reqId; b[2] = chunk; b[3] = chunks; b.writeUInt32LE(firstSeq, 4);
    for (let i = 0; i < events; i++) { b.writeUInt32LE(1767225600 + i, 8 + i * 8); b[12 + i * 8] = 1; }
    return b;
}

function device(): Device {
    const d = new Device();
    d._id = 42; d.address = "00"; d.name = "bench";
    return d;
}

describe("event log chunks", () => {
    test("decode", () => {
        const c = decodeLogChunk(body(7, 1, 3, 300, 24))!;
        expect(c).toMatchObject({ reqId: 7, chunk: 1, chunks: 3, firstSeq: 300 });
        expect(c.events.length).toBe(192);
        expect(decodeLogChunk(body(7, 0, 1, 0, 0))!.events.length).toBe(0); // empty log still answers
    });

    test("bad chunks are refused", () => {
        expect(decodeLogChunk(body(7, 3, 3, 0, 1))).toBeUndefined(); // chunk index past the count
        expect(decodeLogChunk(Buffer.concat([body(7, 0, 1, 0, 1), Buffer.from([1])]))).toBeUndefined(); // not whole events
        expect(decodeLogChunk(Buffer.from([0x10, 1, 2, 3, 4, 5, 6, 7]))).toBeUndefined(); // another command
    });

    test("stored under device, request and chunk", async () => {
        const rows: DeviceLogChunk[] = [];
        const ok = await onLogChunk({ save: async r => { rows.push(r); } }, device(), body(9, 0, 2, 17, 2), "t", new Date(0));
        expect(ok).toBe(true);
        expect(rows[0]).toMatchObject({ _id: "42_9_0", deviceId: 42, reqId: 9, chunk: 0, chunks: 2, firstSeq: 17 });
        expect(rows[0].events.length).toBe(16);
    });
});
