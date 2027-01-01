import { env } from "process";
import { randomUUID } from "crypto";
import { createLogger, format, transports, Logger } from "winston";

// --- Output and correlation model -----------------------------------------
// Every log entry is ONE JSON line on stdout. Grafana Alloy tails the Docker
// log and ships it to Loki (no in-process Loki transport), so a line looks like
//   {"time":"…","level":"info","event":"measurement","msg":"…","trace":"0f8e49ae","device":"…"}
// Alloy turns `level` and `event` into Loki LABELS (low cardinality, a small
// fixed set: see LogEvent) and attaches the context fields (trace, device,
// deviceName, deviceId, srcIp) as structured metadata. Any other field stays in
// the JSON line and is reachable with LogQL `| json`:
//   {app="beepad-udpsrv", event="notification"}               – all notifications
//   {app="beepad-udpsrv"} | device="<addr>"                    – one device
//   {app="beepad-udpsrv"} | trace="<id>"                       – one datagram, end to end
//   {app="beepad-udpsrv"} | json | chunk > 10                  – any other field
// Set LOG_FORMAT=pretty for the old human-readable console format (local dev).
// ---------------------------------------------------------------------------

export type LogEvent =
    | "server"       // socket lifecycle + raw datagram in/out
    | "uplink"       // device identification + packet decode
    | "cmac"         // CMAC verification
    | "measurement"  // persisting a measurement
    | "notification" // battery / weight-alarm notifications
    | "fw"           // firmware update over NB-IoT (offer, chunks, reports)
    | "health"       // scale health trailer: reset cause, modem re-attaches (packetType 3)
    | "schedule"     // measurement schedule: pending change sent, scale's report (packetType 4)
    | "log";         // scale event log chunks (service uplink 0x12)

export interface LogFields {
    trace?: string;       // per-datagram correlation id (see newTrace)
    device?: string;      // NB-IoT composed address once known
    deviceName?: string;
    deviceId?: number;
    srcIp?: string;
    [key: string]: unknown;
}

/**
 * Build the winston meta for a log call: `event` becomes a low-cardinality Loki
 * LABEL downstream, the rest are high-cardinality JSON fields. Use this
 * everywhere instead of hand-writing `{ labels: { … } }`.
 */
export function evt(event: LogEvent, fields: LogFields = {}) {
    return { labels: { event }, ...fields };
}

/** Short correlation id shared by every log line from one inbound datagram. */
export function newTrace(): string {
    return randomUUID().slice(0, 8);
}

// Base pipeline: timestamp + printf-style %s interpolation.
const baseFormat = format.combine(format.timestamp(), format.splat());

/** One JSON object per line: time, level, event, msg first, then the context fields. */
export const jsonLine = format.printf((info: any) => {
    const { level, message, timestamp, labels, ...rest } = info;
    const entry: Record<string, unknown> = { time: timestamp, level };
    if (labels?.event) entry.event = labels.event;
    entry.msg = message;
    return JSON.stringify({ ...entry, ...rest }, jsonSafe);
});

/** Human-readable line for local development (LOG_FORMAT=pretty). */
const prettyLine = format.printf((info: any) => {
    const { level, message, timestamp, labels, ...rest } = info;
    const ev = labels?.event ? ` [${labels.event}]` : "";
    const extra = Object.keys(rest).length ? " " + JSON.stringify(rest, jsonSafe) : "";
    return `${timestamp} ${level}${ev}: ${message}${extra}`;
});

/** Keep JSON.stringify total: bigint as string, Buffer as hex, Error with its stack. */
function jsonSafe(_key: string, value: unknown): unknown {
    if (typeof value === "bigint") return value.toString();
    if (value && typeof value === "object" && (value as any).type === "Buffer" && Array.isArray((value as any).data)) {
        return Buffer.from((value as any).data).toString("hex");
    }
    if (value instanceof Error) return { name: value.name, message: value.message, stack: value.stack };
    return value;
}

const logger: Logger = createLogger({
    level: "debug",
    format: baseFormat,
    transports: [
        new transports.Console({
            format: env.LOG_FORMAT === "pretty" ? prettyLine : jsonLine,
        }),
    ],
});

export default logger;
