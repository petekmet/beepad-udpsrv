import { splitMeasurementFw } from "../src/fw/fw-protocol";
import { Device } from "../src/model/device";
import { DeviceSchedule } from "../src/model/device-schedule.entity";
import {
    encodeLegacyInterval, encodeSetSchedule, onScheduleUplink, resetScheduleCacheForTest, ScheduleStore, stepSchedule,
} from "../src/service/schedule-service";

const NOW = new Date("2026-12-01T07:20:00Z");
const DEFAULTS = { summerDay: 30, summerNight: 120, winterDay: 240, winterNight: 240 };

function pendingRow(sentFields = 0): DeviceSchedule {
    return Object.assign(new DeviceSchedule(), {
        _id: 42, status: "PENDING", source: "USER", requestedAt: new Date("2026-11-30T05:00:00Z"),
        desiredSummerDay: 20, desiredSummerNight: 60, desiredWinterDay: 120, desiredWinterNight: 240, sentFields,
    });
}

describe("schedule trailer (packetType 4)", () => {
    it("splits after the health trailer", () => {
        const body = Buffer.alloc(35, 7);
        const fw = Buffer.from([1, 8, 14, 50, 1, 1]);
        const health = Buffer.from([0, 0, 0, 0]);
        const sched = Buffer.alloc(8);
        [20, 60, 120, 240].forEach((v, i) => sched.writeUInt16LE(v, 2 * i));
        const cmac = Buffer.from([1, 2, 3, 4]);
        const split = splitMeasurementFw(Buffer.concat([body, fw, health, sched, cmac]), true, true)!;
        expect(split.schedule).toEqual({ summerDay: 20, summerNight: 60, winterDay: 120, winterNight: 240 });
        expect(split.health!.resetCause).toBe(0);
        expect(split.measurement.length).toBe(39);
        expect(splitMeasurementFw(Buffer.concat([body, fw, health, cmac]), true, true)).toBeUndefined();
    });
});

describe("encoding", () => {
    it("0x0F carries version 1 and four u16 LE", () => {
        expect(encodeSetSchedule([20, 60, 120, 600]).toString("hex")).toBe("0f01" + "1400" + "3c00" + "7800" + "5802");
    });
    it("legacy downlinks 4..7 carry one u16 LE", () => {
        expect(encodeLegacyInterval(0, 20).toString("hex")).toBe("041400");
        expect(encodeLegacyInterval(3, 240).toString("hex")).toBe("07f000");
    });
});

describe("stepSchedule", () => {
    it("sends 0x0F to a scale that reports its schedule, and confirms it from the next report", () => {
        const r = pendingRow();
        const s = stepSchedule(r, DEFAULTS, true, true, NOW);
        expect(s.downlink![0]).toBe(0x0f);
        expect(r.status).toBe("SENT");
        expect(r.sentAt).toEqual(NOW);
        expect(r.lastDownlinkRequestAt).toEqual(NOW);
        const later = new Date(NOW.getTime() + 3600e3);
        const s2 = stepSchedule(r, { summerDay: 20, summerNight: 60, winterDay: 120, winterNight: 240 }, false, true, later);
        expect(s2.downlink).toBeUndefined();
        expect(r.status).toBe("APPLIED");
        expect(r.appliedAt).toEqual(later);
        expect(r.reportedSummerDay).toBe(20);
    });

    it("re-sends 0x0F on the next request while the report still differs (downlink lost)", () => {
        const r = pendingRow();
        stepSchedule(r, DEFAULTS, true, true, NOW);
        const s = stepSchedule(r, DEFAULTS, true, true, new Date(NOW.getTime() + 86400e3));
        expect(s.downlink![0]).toBe(0x0f);
        expect(r.status).toBe("SENT");
    });

    it("waits while a firmware offer or Device.downlinkData answers the request", () => {
        const r = pendingRow();
        const s = stepSchedule(r, DEFAULTS, true, false, NOW);
        expect(s.downlink).toBeUndefined();
        expect(r.status).toBe("PENDING");
        expect(r.lastDownlinkRequestAt).toEqual(NOW);
    });

    it("sends nothing on an uplink without a downlink request", () => {
        const r = pendingRow();
        expect(stepSchedule(r, DEFAULTS, false, true, NOW).downlink).toBeUndefined();
        expect(r.status).toBe("PENDING");
    });

    it("older firmware: one interval per request, skipping those already right, then SENT", () => {
        const r = pendingRow(0b1000); // winter night needs nothing (240 already)
        const types: number[] = [];
        for (let day = 0; day < 4; day++) {
            const s = stepSchedule(r, undefined, true, true, new Date(NOW.getTime() + day * 86400e3));
            if (s.downlink) types.push(s.downlink[0]);
        }
        expect(types).toEqual([4, 5, 6]);
        expect(r.status).toBe("SENT");
        expect(r.appliedAt).toBeNull();
    });

    it("nothing pending: only records the request and the report", () => {
        const r = Object.assign(new DeviceSchedule(), { _id: 42 });
        const s = stepSchedule(r, DEFAULTS, true, true, NOW);
        expect(s.downlink).toBeUndefined();
        expect(s.changed).toBe(true);
        expect(r.status).toBe("NONE");
        expect(r.reportedWinterDay).toBe(240);
    });
});

describe("onScheduleUplink", () => {
    class MemStore implements ScheduleStore {
        row?: DeviceSchedule;
        writes = 0;
        async update<T>(id: number, fn: (row: DeviceSchedule, exists: boolean) => { result: T; write: boolean }): Promise<T> {
            const row = this.row ?? Object.assign(new DeviceSchedule(), { _id: id });
            const { result, write } = fn(row, !!this.row);
            if (write) { this.row = row; this.writes++; }
            return result;
        }
    }
    const device = Object.assign(new Device(), { _id: 42, address: "a", name: "bench", deviceClass: 2 });
    beforeEach(() => resetScheduleCacheForTest());

    it("an unchanged report without a downlink request does no Datastore work", async () => {
        const store = new MemStore();
        await onScheduleUplink(store, device, DEFAULTS, false, true, "t", NOW);
        await onScheduleUplink(store, device, DEFAULTS, false, true, "t", NOW);
        expect(store.writes).toBe(1);
    });

    it("answers a downlink request with the pending change", async () => {
        const store = new MemStore();
        store.row = pendingRow();
        const dl = await onScheduleUplink(store, device, DEFAULTS, true, true, "t", NOW);
        expect(dl![0]).toBe(0x0f);
        expect(store.row!.status).toBe("SENT");
    });

    it("ignores devices without CMAC", async () => {
        const store = new MemStore();
        store.row = pendingRow();
        const dl = await onScheduleUplink(store, Object.assign(new Device(), { ...device, deviceClass: 4 }), DEFAULTS, true, true, "t", NOW);
        expect(dl).toBeUndefined();
        expect(store.writes).toBe(0);
    });
});
