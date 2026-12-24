/**
 * What the peers of a chat send each other, before it is encrypted:
 * - members: who the sender is connected to; the first one also says hello,
 * - text: a chat message,
 * - file-start, file-chunk, file-end: a file, cut into pieces,
 * - heartbeat: nothing but a sign that the sender is still there.
 */
type Packet =
    | {type: 'members', ids: string[]}
    | {type: 'heartbeat'}
    | {type: 'text', text: string}
    | {type: 'file-start', fileId: string, fileName: string, fileSize: number, fileType: string, totalChunks: number}
    | {type: 'file-chunk', fileId: string, chunkIndex: number, chunk: ArrayBuffer}
    | {type: 'file-end', fileId: string};

/** The two messages that open a connection, before there is a session to send packets over. */
export type Handshake =
    | {type: 'offer', keys: ArrayBuffer}
    | {type: 'answer', keys: ArrayBuffer};

export default Packet;

/** The fields that hold raw bytes, which JSON would bloat. No packet has more than one. */
const BINARY_FIELDS = {'file-chunk': 'chunk', 'offer': 'keys', 'answer': 'keys'};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Lays a packet out as the length of a JSON header, the header and then the raw bytes, if it has any. */
export function encode(packet: Packet | Handshake): Uint8Array<ArrayBuffer> {
    const header: Record<string, unknown> = {...packet};
    const field = BINARY_FIELDS[packet.type];
    const body = field === undefined ? new Uint8Array(0) : new Uint8Array(header[field] as ArrayBuffer);
    delete header[field];
    const json = encoder.encode(JSON.stringify(header));

    const bytes = new Uint8Array(4 + json.byteLength + body.byteLength);
    new DataView(bytes.buffer).setUint32(0, json.byteLength);
    bytes.set(json, 4);
    bytes.set(body, 4 + json.byteLength);

    return bytes;
}

export function decode(bytes: Uint8Array): Packet | Handshake {
    const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0);
    const packet = JSON.parse(decoder.decode(bytes.subarray(4, 4 + length)));
    const field = BINARY_FIELDS[packet.type];

    if (field !== undefined) {
        packet[field] = bytes.slice(4 + length).buffer;
    }

    return packet;
}
