import { format } from "winston";
import { evt, jsonLine } from "../src/utils/logger";

// Render one entry through the same pipeline the console transport uses.
function render(message: string, meta: Record<string, unknown>, ...splat: unknown[]): any {
    const pipeline = format.combine(format.timestamp(), format.splat(), jsonLine);
    const info: any = { level: "info", message, ...meta, [Symbol.for("level")]: "info", [Symbol.for("splat")]: splat };
    const out = pipeline.transform(info) as any;
    return JSON.parse(out[Symbol.for("message")]);
}

describe("JSON console logs", () => {
    it("writes one JSON object with time, level, event, msg and context fields", () => {
        const line = render("Measurement %s stored", evt("measurement", { trace: "abcd1234", device: "dev1", deviceId: 42 }), "m1");
        expect(Object.keys(line).slice(0, 4)).toEqual(["time", "level", "event", "msg"]);
        expect(line).toMatchObject({ level: "info", event: "measurement", msg: "Measurement m1 stored", trace: "abcd1234", device: "dev1", deviceId: 42 });
        expect(line.labels).toBeUndefined();
    });

    it("leaves out event when none is given", () => {
        const line = render("plain", {});
        expect(line.event).toBeUndefined();
        expect(line.msg).toBe("plain");
    });

    it("serialises Buffers as hex and bigints as strings", () => {
        const line = render("x", { buf: Buffer.from([0xde, 0xad]), big: BigInt(5) });
        expect(line.buf).toBe("dead");
        expect(line.big).toBe("5");
    });
});
