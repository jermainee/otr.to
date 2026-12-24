import {x25519} from "@noble/curves/ed25519.js";
import {ml_kem768} from "@noble/post-quantum/ml-kem.js";
import RoomKey from "./RoomKey";
import Packet, {decode, encode, Handshake} from "../Struct/Packet";

/** What AES-GCM expects for a nonce. */
const IV_LENGTH = 12;

/** How long an X25519 public key is. It comes first in an offer and an answer, the ML-KEM part follows. */
const X25519_LENGTH = 32;

const encoder = new TextEncoder();

/**
 * The peer has the link, but opened the connection with something else than a
 * handshake. Versions before there was one said hello right away.
 */
export class OutdatedPeerError extends Error {
}

interface Dialling {
    /** What the peer that is dialled needs to answer. */
    offer: ArrayBuffer;
    /** Turns the peer's answer into a session with it. */
    complete(answer: unknown): Promise<Session>;
}

/**
 * The encryption between two peers of a chat, for as long as they are
 * connected.
 *
 * The link's key alone would let whoever recorded a chat read it once they get
 * hold of the link, which stays around in a mailbox or a messenger. So every
 * two peers agree on keys of their own, which never leave them and are gone
 * with the connection. They do so twice over: with X25519, and with ML-KEM-768,
 * which a quantum computer cannot break either. The link's key seals the
 * handshake, so only someone who has the link can take part in it.
 *
 * The peer that dialled makes an offer, the other one answers, and after that
 * both can seal and open packets, in the order they were sealed.
 */
export default class Session {
    /** How many packets were sealed and opened so far. */
    private sealed = 0;
    private opened = 0;

    private constructor(private readonly sealing: CryptoKey, private readonly opening: CryptoKey) {
    }

    /** Starts a session with a peer this browser dialled. */
    public static async dial(room: RoomKey, own: string, peer: string): Promise<Dialling> {
        const pair = await generatePair();
        const kem = ml_kem768.keygen();
        const offered = join(pair.publicKey, kem.publicKey);

        return {
            offer: await room.seal({type: 'offer', keys: offered}, own),
            complete: async answer => {
                const answered = await openHandshake(room, answer, peer, 'answer');
                const [theirKey, ciphertext] = split(answered);
                const secret = join(ml_kem768.decapsulate(ciphertext, kem.secretKey), await pair.agree(theirKey));

                return Session.from(secret, join(offered, answered), own, peer);
            },
        };
    }

    /** Starts a session with a peer that dialled this browser, from the offer it sent. */
    public static async answer(room: RoomKey, own: string, peer: string, offer: unknown): Promise<{answer: ArrayBuffer, session: Session}> {
        const offered = await openHandshake(room, offer, peer, 'offer');
        const [theirKey, theirKem] = split(offered);
        const pair = await generatePair();
        const {cipherText, sharedSecret} = ml_kem768.encapsulate(theirKem);
        const answered = join(pair.publicKey, cipherText);
        const secret = join(sharedSecret, await pair.agree(theirKey));

        return {
            answer: await room.seal({type: 'answer', keys: answered}, own),
            session: await Session.from(secret, join(offered, answered), own, peer),
        };
    }

    /** Each direction gets a key of its own, so the two never use the same nonce with the same key. */
    private static async from(secret: ArrayBuffer, handshake: ArrayBuffer, own: string, peer: string): Promise<Session> {
        const salt = await window.crypto.subtle.digest('SHA-256', handshake);

        return new Session(await derive(secret, salt, own, peer), await derive(secret, salt, peer, own));
    }

    /** Encrypts the next packet for the peer. */
    public seal(packet: Packet): Promise<ArrayBuffer> {
        return window.crypto.subtle.encrypt({name: 'AES-GCM', iv: nonce(this.sealed++)}, this.sealing, encode(packet));
    }

    /** Decrypts the next packet from the peer, and rejects anything else, such as one that came before. */
    public async open(data: unknown): Promise<Packet> {
        const plain = await window.crypto.subtle.decrypt({name: 'AES-GCM', iv: nonce(this.opened++)}, this.opening, data as BufferSource);

        return decode(new Uint8Array(plain)) as Packet;
    }
}

/**
 * The nonce of a packet is its number. Both ends count along, so it needs no
 * sending, and a packet that was repeated, reordered or held back on the way
 * does not open.
 */
function nonce(count: number): Uint8Array<ArrayBuffer> {
    const bytes = new Uint8Array(IV_LENGTH);
    const view = new DataView(bytes.buffer);
    view.setUint32(IV_LENGTH - 8, Math.floor(count / 2 ** 32));
    view.setUint32(IV_LENGTH - 4, count % 2 ** 32);

    return bytes;
}

/** Opens a message of the handshake, and rejects anything else someone with the link may have sent. */
async function openHandshake(room: RoomKey, data: unknown, sender: string, type: Handshake['type']): Promise<ArrayBuffer> {
    const message = await room.open(data, sender);

    if (message.type !== 'offer' && message.type !== 'answer') {
        throw new OutdatedPeerError('Expected a handshake');
    }

    if (message.type !== type) {
        throw new Error('Expected an ' + type);
    }

    return message.keys;
}

/** Takes the X25519 key and the ML-KEM part of an offer or an answer apart. */
function split(keys: ArrayBuffer): [Uint8Array<ArrayBuffer>, Uint8Array<ArrayBuffer>] {
    return [new Uint8Array(keys.slice(0, X25519_LENGTH)), new Uint8Array(keys.slice(X25519_LENGTH))];
}

function join(...parts: (ArrayBuffer | Uint8Array)[]): ArrayBuffer {
    const arrays = parts.map(part => new Uint8Array(part));
    const joined = new Uint8Array(arrays.reduce((length, array) => length + array.byteLength, 0));
    let offset = 0;

    arrays.forEach(array => {
        joined.set(array, offset);
        offset += array.byteLength;
    });

    return joined.buffer;
}

/** One end of an X25519 key exchange. */
interface KeyPair {
    publicKey: ArrayBuffer | Uint8Array;
    /** Works out the secret shared with whoever holds the other public key. */
    agree(peer: Uint8Array<ArrayBuffer>): Promise<ArrayBuffer | Uint8Array>;
}

/**
 * Makes a new X25519 key, with the browser's own implementation if it has one.
 * Chrome only does since version 133, Firefox since 130 and Safari since 17.
 */
async function generatePair(): Promise<KeyPair> {
    const {subtle} = window.crypto;
    let pair: CryptoKeyPair;

    try {
        pair = await subtle.generateKey({name: 'X25519'}, false, ['deriveBits']) as CryptoKeyPair;
    } catch {
        const {secretKey, publicKey} = x25519.keygen();

        return {publicKey, agree: async peer => x25519.getSharedSecret(secretKey, peer)};
    }

    return {
        publicKey: await subtle.exportKey('raw', pair.publicKey),
        agree: async peer => {
            const key = await subtle.importKey('raw', peer, {name: 'X25519'}, false, []);

            return subtle.deriveBits({name: 'X25519', public: key}, pair.privateKey, 256);
        },
    };
}

/**
 * The key for what one peer sends the other. It comes out of both secrets, so
 * it stays safe as long as either X25519 or ML-KEM does, and is tied to all of
 * the handshake.
 */
async function derive(secret: ArrayBuffer, salt: ArrayBuffer, from: string, to: string): Promise<CryptoKey> {
    const material = await window.crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveKey']);

    return window.crypto.subtle.deriveKey(
        {name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode(JSON.stringify(['otr.to session', from, to]))},
        material,
        {name: 'AES-GCM', length: 256},
        false,
        ['encrypt', 'decrypt'],
    );
}
