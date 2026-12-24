import {waitFor} from "@testing-library/react";
import RoomKey from "../Service/RoomKey";
import Session from "../Service/Session";
import Packet from "../Struct/Packet";
import FakePeer, {FakeDataConnection} from "../__mocks__/peerjs";

/** The browser at the other end of a fake connection, once it shook hands with the one under test. */
interface FarEnd {
    session: Session;
    /** How much of what was sent over the connection it has read, the handshake included. */
    read: number;
    opened: Promise<Packet>[];
}

const farEnds = new WeakMap<FakeDataConnection, Promise<FarEnd>>();

/** The other end of a connection, which shakes hands first if it has not yet. */
export function farEnd(connection: FakeDataConnection, room: RoomKey): Promise<FarEnd> {
    if (!farEnds.has(connection)) {
        farEnds.set(connection, shakeHands(connection, room));
    }

    return farEnds.get(connection);
}

async function shakeHands(connection: FakeDataConnection, room: RoomKey): Promise<FarEnd> {
    const [peer] = FakePeer.instances;

    if (peer.outgoing.includes(connection)) {
        // The browser under test dialled, so it makes the offer.
        await waitFor(() => expect(connection.sent).toHaveLength(1));
        const {answer, session} = await Session.answer(room, connection.peer, peer.id, connection.sent[0]);
        await connection.emitAndSettle('data', answer);

        return {session, read: 1, opened: []};
    }

    const dialling = await Session.dial(room, connection.peer, peer.id);
    await connection.emitAndSettle('data', dialling.offer);

    return {session: await dialling.complete(connection.sent[0]), read: 1, opened: []};
}

/** Seals a packet the way the other end of a connection would. */
export async function sealAtFarEnd(connection: FakeDataConnection, room: RoomKey, packet: Packet): Promise<ArrayBuffer> {
    return (await farEnd(connection, room)).session.seal(packet);
}

/** Every packet sent over a connection so far, opened the way its other end would. */
export async function openAtFarEnd(connection: FakeDataConnection, room: RoomKey): Promise<Packet[]> {
    const end = await farEnd(connection, room);

    while (end.read < connection.sent.length) {
        end.opened.push(end.session.open(connection.sent[end.read++]));
    }

    return Promise.all(end.opened);
}
