import { BaseEntity, Entity, Field } from "ts-datastore-orm";

// Measurement schedule of one scale, keyed by the Device's numeric id. Shared by three writers,
// so each reads the row in a transaction and writes only its own properties:
//  - admin-api and bpng (the apps) set desired*, status PENDING, source, requestedBy/At and the
//    initial sentFields, and clear sentAt/appliedAt; a Bluetooth write sets reported* directly.
//  - udpsrv (here) sets reported*/reportedAt from the uplink's schedule trailer (packetType 4),
//    lastDownlinkRequestAt, and moves PENDING -> SENT -> APPLIED with sentAt/sentFields/appliedAt.
// Kept apart from Device because several services save the whole Device. Keep the property
// names in step with admin-api ScheduleStore and bpng backend/api/schedule.py.
// Intervals are minutes; 0 means "none" (no pending value, or never reported).
@Entity()
export class DeviceSchedule extends BaseEntity {
    @Field()
    public _id: number = 0; // Device._id

    @Field()
    public desiredSummerDay: number = 0;
    @Field()
    public desiredSummerNight: number = 0;
    @Field()
    public desiredWinterDay: number = 0;
    @Field()
    public desiredWinterNight: number = 0;

    @Field()
    public status: string = "NONE"; // NONE | PENDING | SENT | APPLIED

    @Field()
    public source: string = ""; // ADMIN | USER | BLUETOOTH

    @Field()
    public requestedBy: string = "";

    @Field()
    public requestedAt: Date | null = null;

    @Field()
    public sentAt: Date | null = null;

    // bit i = interval i (summer day, summer night, winter day, winter night) needs no more
    // downlinks; firmware without downlink 0x0F takes one interval per daily downlink
    @Field()
    public sentFields: number = 0;

    @Field()
    public appliedAt: Date | null = null;

    @Field()
    public reportedSummerDay: number = 0;
    @Field()
    public reportedSummerNight: number = 0;
    @Field()
    public reportedWinterDay: number = 0;
    @Field()
    public reportedWinterNight: number = 0;

    @Field()
    public reportedAt: Date | null = null;

    @Field()
    public lastDownlinkRequestAt: Date | null = null;
}
