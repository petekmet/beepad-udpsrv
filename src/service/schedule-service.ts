import { Connection } from "ts-datastore-orm";
import { ScheduleTrailer } from "../fw/fw-protocol";
import { Device } from "../model/device";
import { DeviceSchedule } from "../model/device-schedule.entity";
import logger, { evt } from "../utils/logger";

// Measurement schedule (summer/winter day/night intervals) delivered over NB-IoT.
// The apps (admin-api, bpng) store the wanted intervals on DeviceSchedule as PENDING; this
// module answers the scale's next downlink request with them and confirms them from the
// schedule trailer the scale sends with every uplink (packetType 4).
//  - Firmware with the trailer takes downlink 0x0F: all four intervals at once. It is re-sent on
//    every downlink request until the trailer shows them, so a lost downlink only costs a day.
//  - Older firmware (no trailer) only knows the one-interval downlinks 4..7, so one interval
//    goes out per downlink request and nothing confirms it: the row ends SENT, not APPLIED.

export const DOWNLINK_SET_SCHEDULE = 0x0F;
export const SCHEDULE_DOWNLINK_VERSION = 1;
const LEGACY_TYPES = [4, 5, 6, 7]; // summer day, summer night, winter day, winter night
const ALL_FIELDS = 0x0F;

export type Intervals = [number, number, number, number];

export function desiredOf(r: DeviceSchedule): Intervals {
    return [r.desiredSummerDay, r.desiredSummerNight, r.desiredWinterDay, r.desiredWinterNight];
}

export function reportedOf(r: DeviceSchedule): Intervals {
    return [r.reportedSummerDay, r.reportedSummerNight, r.reportedWinterDay, r.reportedWinterNight];
}

function trailerOf(t: ScheduleTrailer): Intervals {
    return [t.summerDay, t.summerNight, t.winterDay, t.winterNight];
}

function same(a: Intervals, b: Intervals): boolean {
    return a.every((v, i) => v === b[i]);
}

function key(t: ScheduleTrailer): string {
    return trailerOf(t).join(",");
}

/** Downlink "type byte + body" (the Device.downlinkData format). */
export function encodeSetSchedule(v: Intervals): Buffer {
    const b = Buffer.alloc(2 + 8);
    b[0] = DOWNLINK_SET_SCHEDULE;
    b[1] = SCHEDULE_DOWNLINK_VERSION;
    v.forEach((m, i) => b.writeUInt16LE(m, 2 + 2 * i));
    return b;
}

export function encodeLegacyInterval(field: number, minutes: number): Buffer {
    const b = Buffer.alloc(3);
    b[0] = LEGACY_TYPES[field];
    b.writeUInt16LE(minutes, 1);
    return b;
}

function pending(r: DeviceSchedule): boolean {
    return (r.status === "PENDING" || r.status === "SENT") && desiredOf(r).every(v => v > 0);
}

export interface ScheduleStep {
    downlink?: Buffer;
    changed: boolean; // row needs writing
}

/**
 * Apply one uplink to the row (mutates it). Pure, so the rules are unit tested.
 * `canSend`: nothing else (firmware offer, Device.downlinkData) answers this downlink request.
 */
export function stepSchedule(r: DeviceSchedule, trailer: ScheduleTrailer | undefined, downlinkRequest: boolean, canSend: boolean, now: Date): ScheduleStep {
    let changed = false;
    if (trailer) {
        const rep = trailerOf(trailer);
        if (!same(rep, reportedOf(r)) || !r.reportedAt || downlinkRequest) {
            [r.reportedSummerDay, r.reportedSummerNight, r.reportedWinterDay, r.reportedWinterNight] = rep;
            r.reportedAt = now;
            changed = true;
        }
        if (pending(r) && same(rep, desiredOf(r))) {
            r.status = "APPLIED";
            r.appliedAt = now;
            r.sentFields = ALL_FIELDS;
            changed = true;
        }
    }
    if (downlinkRequest) {
        r.lastDownlinkRequestAt = now;
        changed = true;
    }
    if (!downlinkRequest || !canSend || !pending(r)) return { changed };

    const want = desiredOf(r);
    if (trailer) {
        // the scale reports its schedule, so it takes 0x0F; re-sent until the trailer matches
        r.status = "SENT";
        r.sentAt = now;
        r.sentFields = ALL_FIELDS;
        return { downlink: encodeSetSchedule(want), changed: true };
    }
    // older firmware: the next interval not yet sent, one per downlink request
    const field = [0, 1, 2, 3].find(i => (r.sentFields & (1 << i)) === 0);
    if (field === undefined) {
        if (r.status !== "SENT") { r.status = "SENT"; r.sentAt = r.sentAt ?? now; changed = true; }
        return { changed };
    }
    r.sentFields |= 1 << field;
    if ((r.sentFields & ALL_FIELDS) === ALL_FIELDS) {
        r.status = "SENT";
        r.sentAt = now;
    }
    return { downlink: encodeLegacyInterval(field, want[field]), changed: true };
}

// Storage, Datastore in production and a map in tests.
export interface ScheduleStore {
    /** Read the row in a transaction, let fn change it, write it if fn says so. */
    update<T>(deviceId: number, fn: (row: DeviceSchedule, exists: boolean) => { result: T; write: boolean }): Promise<T>;
}

export class DatastoreScheduleStore implements ScheduleStore {
    constructor(private readonly connection: Connection) {}

    async update<T>(deviceId: number, fn: (row: DeviceSchedule, exists: boolean) => { result: T; write: boolean }): Promise<T> {
        const repo = this.connection.getRepository(DeviceSchedule);
        const tx = await this.connection.getTransactionManager({ maxRetry: 2 }).start(async session => {
            const fresh = await repo.findOneWithSession(deviceId, session);
            const row = fresh ?? Object.assign(new DeviceSchedule(), { _id: deviceId });
            const { result, write } = fn(row, !!fresh);
            if (write) repo.upsertWithSession(row, session);
            else await session.rollback();
            return result;
        });
        return tx.value as T;
    }
}

// last trailer seen per device, so an uplink that changes nothing does no Datastore work
const lastTrailer = new Map<number, string>();

export function resetScheduleCacheForTest() {
    lastTrailer.clear();
}

/**
 * One measurement uplink. Returns the downlink to send (0x0F or one of 4..7) when the
 * schedule answers this downlink request.
 */
export async function onScheduleUplink(
    store: ScheduleStore, device: Device, trailer: ScheduleTrailer | undefined,
    downlinkRequest: boolean, canSend: boolean, trace: string, now = new Date(),
): Promise<Buffer | undefined> {
    if (device.deviceClass === 4) return undefined; // no CMAC, nothing authenticated
    if (!downlinkRequest && (!trailer || lastTrailer.get(device._id) === key(trailer))) return undefined;
    const ctx = { trace, device: device.address, deviceName: device.name, deviceId: device._id };
    const step = await store.update(device._id, (row) => {
        const before = row.status;
        const s = stepSchedule(row, trailer, downlinkRequest, canSend, now);
        if (row.status !== before) {
            logger.info("Schedule %s -> %s (summer %d/%d, winter %d/%d min)", before, row.status,
                ...desiredOf(row), evt("schedule", ctx));
        }
        return { result: s, write: s.changed };
    });
    if (trailer) lastTrailer.set(device._id, key(trailer));
    if (step.downlink) {
        logger.info("Schedule downlink type 0x%s sent", step.downlink[0].toString(16), evt("schedule", ctx));
    }
    return step.downlink;
}
