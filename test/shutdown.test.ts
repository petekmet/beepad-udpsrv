import { shutdownReason, processShutdown } from "../src/service/email-service";
import { isShutdownCommandHex } from "../src/service/measurement-service";
import { Measurement } from "../src/model/measurement.entity";
import { Device } from "../src/model/device";

import axios from "axios";
import { env } from "process"; // the module email-service reads, not jest's sandboxed process.env

function m(battery: number, cells: number[], shutdown = true): Measurement {
    const x = new Measurement();
    x.battery = battery;
    [x.weight0, x.weight1, x.weight2, x.weight3] = cells;
    x.weight = cells.reduce((a, c) => a + c, 0);
    x.shutdown = shutdown;
    return x;
}

const now = new Date("2026-12-31T12:00:00Z");

describe("shutdown reason", () => {
    test("a recent shutdown command wins", () => {
        expect(shutdownReason(m(3100, [0, 0, 0, 0]), new Date("2026-12-30T12:00:00Z"), now)).toBe("REMOTE");
    });
    test("an old command is ignored", () => {
        expect(shutdownReason(m(3900, [10, 10, 10, 10]), new Date("2026-12-01T12:00:00Z"), now)).toBeUndefined();
    });
    test("battery below 3.2 V", () => {
        expect(shutdownReason(m(3150, [10, 10, 10, 10]), null, now)).toBe("BATTERY");
    });
    test("no battery reading is not a battery shutdown", () => {
        expect(shutdownReason(m(0, [10, 10, 10, 10]), null, now)).toBeUndefined();
    });
    test("less than 3.5 kg on all cells", () => {
        expect(shutdownReason(m(3900, [1, 1, 1, 0.4]), null, now)).toBe("NO_WEIGHT");
        expect(shutdownReason(m(3900, [1, 1, 1, 0.5]), null, now)).toBeUndefined();
    });
    test("shutdown command hex", () => {
        expect(isShutdownCommandHex("03")).toBe(true);
        expect(isShutdownCommandHex("02")).toBe(false);
        expect(isShutdownCommandHex("0E0100")).toBe(false);
        expect(isShutdownCommandHex("")).toBe(false);
    });
});

describe("processShutdown", () => {
    const post = jest.spyOn(axios, "post").mockResolvedValue({});
    beforeEach(() => {
        post.mockClear();
        env.ADMIN_API_INTERNAL_URL = "http://api";
        env.INTERNAL_API_TOKEN = "t";
    });
    function device(prevShutdown: boolean | undefined): Device {
        const d = new Device();
        d._id = 5; d.address = "abc"; d.name = "Hive";
        if (prevShutdown !== undefined) d.lastMeasurement = m(3900, [10, 10, 10, 10], prevShutdown);
        d.shutdownOrderedAt = new Date("2026-12-31T06:00:00Z");
        return d;
    }
    test("first shutdown uplink notifies with the reason and clears the order", () => {
        const d = device(false);
        processShutdown(d, m(3900, [10, 10, 10, 10]), "tr", now);
        expect(post).toHaveBeenCalledTimes(1);
        expect(post.mock.calls[0][0]).toBe("http://api/internal/notify/shutdown");
        expect(post.mock.calls[0][1]).toEqual({ deviceId: 5, reason: "REMOTE", batteryMv: 3900, weight: 40 });
        expect(d.shutdownOrderedAt).toBeNull();
    });
    test("a repeated shutdown uplink does not notify again", () => {
        processShutdown(device(true), m(3900, [10, 10, 10, 10]), "tr", now);
        expect(post).not.toHaveBeenCalled();
    });
    test("a normal uplink does nothing", () => {
        const d = device(false);
        processShutdown(d, m(3900, [10, 10, 10, 10], false), "tr", now);
        expect(post).not.toHaveBeenCalled();
        expect(d.shutdownOrderedAt).not.toBeNull();
    });
    test("unknown reason is sent as null", () => {
        const d = device(undefined);
        d.shutdownOrderedAt = null;
        processShutdown(d, m(3900, [10, 10, 10, 10]), "tr", now);
        expect((post.mock.calls[0][1] as any).reason).toBeNull();
    });
});
