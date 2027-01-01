import { Connection } from "ts-datastore-orm";
import { Device } from "../model/device";
import { DeviceLogChunk } from "../model/device-log-chunk.entity";
import logger, { evt } from "../utils/logger";

// Service uplink (packetType 1) command with a piece of the scale's event log.
// Body: cmd u8, reqId u8, chunk u8, chunks u8, firstSeq u32 LE, then 8-byte events.
export const SERVICE_LOG_CHUNK = 0x12;
export const LOG_EVENT_SIZE = 8;
const HEADER = 8;

export interface LogChunk { reqId: number; chunk: number; chunks: number; firstSeq: number; events: Buffer }

export function decodeLogChunk(body: Buffer): LogChunk | undefined {
    if (body.length < HEADER || body[0] !== SERVICE_LOG_CHUNK) return undefined;
    const events = body.subarray(HEADER);
    if (events.length % LOG_EVENT_SIZE !== 0 || body[3] === 0 || body[2] >= body[3]) return undefined;
    return { reqId: body[1], chunk: body[2], chunks: body[3], firstSeq: body.readUInt32LE(4), events: Buffer.from(events) };
}

export interface LogChunkStore { save(row: DeviceLogChunk): Promise<void> }

export class DatastoreLogChunkStore implements LogChunkStore {
    constructor(private connection: Connection) {}
    async save(row: DeviceLogChunk): Promise<void> {
        await this.connection.getRepository(DeviceLogChunk).upsert(row);
    }
}

/** A LOG_CHUNK service uplink: store it. Never answered, the scale doesn't wait. */
export async function onLogChunk(store: LogChunkStore, device: Device, body: Buffer, trace: string, now = new Date()): Promise<boolean> {
    const ctx = { trace, device: device.address, deviceName: device.name, deviceId: device._id };
    const c = decodeLogChunk(body);
    if (!c) {
        logger.warn("Bad log chunk %s", body.toString("hex"), evt("log", ctx));
        return false;
    }
    const row = Object.assign(new DeviceLogChunk(), {
        _id: `${device._id}_${c.reqId}_${c.chunk}`, deviceId: device._id, reqId: c.reqId, chunk: c.chunk,
        chunks: c.chunks, firstSeq: c.firstSeq, events: c.events, receivedAt: now,
    });
    await store.save(row);
    logger.info("Log request %d chunk %d/%d: %d events from seq %d", c.reqId, c.chunk + 1, c.chunks,
        c.events.length / LOG_EVENT_SIZE, c.firstSeq, evt("log", ctx));
    return true;
}
