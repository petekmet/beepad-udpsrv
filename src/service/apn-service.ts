// Keeps UDP port open for incoming messages
import { AesCmac } from "aes-cmac";
import { AddressInfo } from "net";
import { Connection, createConnection } from "ts-datastore-orm";
import { Device } from "../model/device";
import { createDownlinkMessage, messageWithMac } from "../utils/message-utils";
import { uplinkPacket, UplinkPacketHeader, uplinkPacketHeader } from "../utils/structbuffer";
import { processEmailAlerts } from "./email-service";
import { createMeasurementFromPacket, saveMeasurementForDevice } from "./measurement-service";
import logger, { evt } from "../utils/logger";
import { FwVersionTrailer, HealthTrailer, ScheduleTrailer, splitMeasurementFw, UPLINK_MEASUREMENT, UPLINK_MEASUREMENT_FW, UPLINK_MEASUREMENT_HEALTH, UPLINK_MEASUREMENT_SCHEDULE, UPLINK_SERVICE } from "../fw/fw-protocol";
import { DatastoreScheduleStore, onScheduleUplink } from "./schedule-service";
import { onHealthReport } from "./health-service";
import { DatastoreLogChunkStore, onLogChunk, SERVICE_LOG_CHUNK } from "./event-log-service";
import { offerFor, onServiceUplink, onVersionReport } from "../fw/fw-service";
import { DatastoreFwStore } from "../fw/fw-store";
import { cacheDevice, cachedDevice } from "./device-cache";

// emits on new datagram msg
export async function apnServiceGetResponseBuffer(msg: Buffer, info: AddressInfo, trace: string): Promise<Buffer | undefined> {
    // verify cmac
    // extract device address
    // extract packet type
    // extract cmac
    // calculate cmac
    // decode header
    // const packet = uplinkPacket.decode(msg, true);
    const packetHeader: UplinkPacketHeader = uplinkPacketHeader.decode(msg, true);
    const nbiotComposedAddress: string = msg.subarray(0, 16).toString("hex");
    logger.info("NB-IoT device composed address: %s", nbiotComposedAddress, evt("uplink", { trace, device: nbiotComposedAddress }));
    // console.log("Decoded packet header:", packetHeader);

    // get device properties
    const connection = createConnection({ keyFilename: process.env.GOOGLE_SERVICE_ACCOUNT! });
    // service uplinks (FW chunk requests and reports) may use a cached Device, see device-cache.ts
    const service = packetHeader.packetType == UPLINK_SERVICE;
    let d = service ? cachedDevice(nbiotComposedAddress) : undefined;
    if (!d) {
        const repostory = connection.getRepository(Device);
        d = await repostory.query().filter("address", nbiotComposedAddress).findOne();
        if (d) cacheDevice(d);
    }

    if (d) {
        const ctx = { trace, device: d.address, deviceName: d.name, deviceId: d._id };
        logger.info("Device: %s %s %s", d._id, d.address, d.name, evt("uplink", ctx));
        // verify cmac
        const key = Buffer.from(d!.nwkSKey, "hex");
        const cmac = msg.subarray(msg.length - 4);
        const cmacNumber = cmac.readInt32LE();
        const aesCmac = new AesCmac(key);
        const result = aesCmac.calculate(msg.subarray(0, msg.length - 4));
        const calculatedCmacNumber: number = result.subarray(0, 4).readInt32LE();
        if (calculatedCmacNumber == cmacNumber || d.deviceClass == 4) {
            if (d.deviceClass == 4) {
                logger.warn("WARNING: Cmac check skipped, device class 4", evt("cmac", ctx));
            } else {
                logger.info("Cmac ok", evt("cmac", ctx));
            }
            const downlinkData = d?.downlinkData ? Buffer.from(d.downlinkData, "hex") : undefined;
            const packetPayload = msg.subarray(17); // skip header at pos 17
            return processUplinkData(connection, d, packetHeader, packetPayload, trace, downlinkData);
        } else {
            logger.warn("WARNING: Device CMAC failure %s", nbiotComposedAddress, evt("cmac", ctx));
        }
    } else {
        logger.warn("WARNING: Device unknown %s", nbiotComposedAddress, evt("uplink", { trace, device: nbiotComposedAddress }));
    }
}

export async function processUplinkData(
    connection: Connection,
    device: Device,
    packetHeader: UplinkPacketHeader,
    packetPayload: Buffer,
    trace: string,
    downlinkData?: Buffer
): Promise<Buffer | undefined> {
    const ctx = { trace, device: device.address, deviceName: device.name, deviceId: device._id };
    const key = Buffer.from(device.nwkSKey, "hex");

    if (packetHeader.packetType === UPLINK_SERVICE) {
        const body = packetPayload.subarray(0, packetPayload.length - 4);
        if (body[0] === SERVICE_LOG_CHUNK) { // event log piece: stored, not answered
            try {
                await onLogChunk(new DatastoreLogChunkStore(connection), device, body, trace);
            } catch (e) {
                logger.error("Log chunk failed: %s", (e as Error)?.stack ?? e, evt("log", ctx));
            }
            return undefined;
        }
        // firmware update service packet: no measurement, no flags, always answered
        try {
            const reply = await onServiceUplink(new DatastoreFwStore(connection), device, packetPayload.subarray(0, packetPayload.length - 4), trace);
            return reply ? messageWithMac(createDownlinkMessage(packetHeader, reply), key) : undefined;
        } catch (e) {
            logger.error("FW service uplink failed: %s", (e as Error)?.stack ?? e, evt("fw", ctx));
            return undefined;
        }
    }

    const type = packetHeader.packetType;
    if (type !== UPLINK_MEASUREMENT && type !== UPLINK_MEASUREMENT_FW && type !== UPLINK_MEASUREMENT_HEALTH && type !== UPLINK_MEASUREMENT_SCHEDULE) {
        logger.warn("WARNING: unknown packet type %d", packetHeader.packetType, evt("uplink", ctx));
        return undefined;
    }

    // packetType 2 = the type 0 measurement plus a firmware version trailer,
    // packetType 3 = type 2 plus a health trailer, packetType 4 = type 3 plus a schedule trailer
    let measurementPayload = packetPayload;
    let version: FwVersionTrailer | undefined;
    let health: HealthTrailer | undefined;
    let schedule: ScheduleTrailer | undefined;
    if (type === UPLINK_MEASUREMENT_FW || type === UPLINK_MEASUREMENT_HEALTH || type === UPLINK_MEASUREMENT_SCHEDULE) {
        const split = splitMeasurementFw(packetPayload, type >= UPLINK_MEASUREMENT_HEALTH, type === UPLINK_MEASUREMENT_SCHEDULE);
        if (!split) {
            logger.warn("WARNING: packet type %d with bad length %d", type, packetPayload.length, evt("uplink", ctx));
            return undefined;
        }
        measurementPayload = split.measurement;
        version = split.version;
        health = split.health;
        schedule = split.schedule;
    }

    try {
        const packet = uplinkPacket.decode(new Uint8Array(measurementPayload), true);
        logger.info("Decoded uplink packet type %d %s", packetHeader.packetType, packet, evt("uplink", ctx));
        if (packet.flags.weatherSensorFault) {
            logger.warn("WARNING: BME280 weather sensor fault reported; temperature/humidity/pressure are invalid (0)", evt("uplink", ctx));
        }
        const measurement = createMeasurementFromPacket(packet, device, trace);
        const duplicate = !!device.lastMeasurement && device.lastMeasurement.cnt == measurement.cnt;
        if (duplicate) {
            logger.warn("WARNING: Device duplicate last cnt, no save", evt("uplink", ctx));
        }

        // firmware: runs for a duplicate cnt too, because the scale restarts its
        // counter at 0 on every boot, and the first uplink after a boot is the one
        // that reports a new version and asks for a downlink. A pending update
        // offer goes ahead of Device.downlinkData, which stays queued.
        let offer: Buffer | undefined;
        try {
            const fwStore = new DatastoreFwStore(connection);
            if (version) await onVersionReport(fwStore, device, version, trace, new Date(),
                packet.flags.lfClockReported ? !!packet.flags.lfClockCrystal : null);
            if (health) await onHealthReport(connection, device, health, trace);
            if (packet.flags.downlinkRequest) offer = await offerFor(fwStore, device, version, trace);
        } catch (e) {
            logger.error("FW version/offer handling failed: %s", (e as Error)?.stack ?? e, evt("fw", ctx));
        }

        // measurement schedule: a pending change answers the downlink request when neither a
        // firmware offer nor Device.downlinkData does (runs for a duplicate cnt too, see above)
        let scheduleDownlink: Buffer | undefined;
        try {
            const downlinkDataGoesOut = !duplicate && !!downlinkData && downlinkData.length > 0;
            scheduleDownlink = await onScheduleUplink(new DatastoreScheduleStore(connection), device, schedule,
                packet.flags.downlinkRequest, !offer && !downlinkDataGoesOut, trace);
        } catch (e) {
            logger.error("Schedule handling failed: %s", (e as Error)?.stack ?? e, evt("schedule", ctx));
        }

        if (!duplicate) {
            await processEmailAlerts(connection, device, measurement, trace);
            const sendDownlinkData = packet.flags.downlinkRequest && !offer;
            saveMeasurementForDevice(connection, device, measurement, sendDownlinkData, trace);
            if (!offer && sendDownlinkData && downlinkData) {
                return messageWithMac(createDownlinkMessage(packetHeader, downlinkData), key);
            }
            // A queued reset also answers an uplink that didn't ask for a downlink: a scale whose
            // clock went back stops asking for weeks (the firmware's 24 h check compares against
            // the last request's time), and the scale still processes a downlink that arrives
            // right after its send. It stays queued, so the boot uplink after the reset, which
            // does ask, takes it and clears it. Only reset: it proves itself by that request;
            // any other command would be repeated on every uplink until the next request.
            if (!offer && !packet.flags.downlinkRequest && isResetCommand(downlinkData)) {
                logger.info("Queued reset sent without a downlink request", evt("measurement", ctx));
                return messageWithMac(createDownlinkMessage(packetHeader, downlinkData!), key);
            }
            logger.info("Measurement on %s saved on %s", new Date(packet.measurementTimestamp * 1000), measurement.asOn, evt("measurement", ctx));
        }
        if (offer) {
            return messageWithMac(createDownlinkMessage(packetHeader, offer), key);
        }
        if (scheduleDownlink) {
            return messageWithMac(createDownlinkMessage(packetHeader, scheduleDownlink), key);
        }
        if (packet.flags.downlinkRequest) {
            // nothing pending: answer with the time (downlink type 0), so the scale
            // knows its request got through and does not ask again on the next transmit
            return messageWithMac(createDownlinkMessage(packetHeader), key);
        }
    } catch {
        logger.warn("WARNING: could not decode packet", evt("uplink", ctx));
    }
}

/** Device.downlinkData that is the reset command (type 0x02, no body). */
export function isResetCommand(downlinkData?: Buffer): boolean {
    return !!downlinkData && downlinkData.length === 1 && downlinkData[0] === DOWNLINK_RESET;
}

const DOWNLINK_RESET = 0x02;
