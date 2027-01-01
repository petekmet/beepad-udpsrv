import { BaseEntity, Entity, Field } from "ts-datastore-orm";

// One service uplink of a scale's event log (beepad-scale-arduino src/eventlog.*),
// keyed "{deviceId}_{reqId}_{chunk}" so a repeated chunk overwrites itself.
// udpsrv is the only writer; beepad-admin-api reads the rows of a device
// (equality filter on deviceId, built-in index) and decodes the events.
@Entity()
export class DeviceLogChunk extends BaseEntity {
    @Field()
    public _id: string = "";

    @Field({ index: true })
    public deviceId: number = 0; // Device._id

    @Field()
    public reqId: number = 0;    // from the LOG_REQ downlink the admin queued

    @Field()
    public chunk: number = 0;

    @Field()
    public chunks: number = 0;

    @Field()
    public firstSeq: number = 0; // sequence number of the first event in this chunk

    @Field()
    public events: Buffer = Buffer.alloc(0); // 8 bytes each: time u32, code u8, a u8, b u16 (LE)

    @Field()
    public receivedAt: Date = new Date();
}
