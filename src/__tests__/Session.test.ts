import {ml_kem768} from "@noble/post-quantum/ml-kem.js";
import RoomKey from "../Service/RoomKey";
import Session from "../Service/Session";

// The library's object is frozen; a copy lets a test stand in for one of its answers.
jest.mock('@noble/post-quantum/ml-kem.js', () => {
    const actual = jest.requireActual('@noble/post-quantum/ml-kem.js');

    return {...actual, ml_kem768: {...actual.ml_kem768}};
});

const SECRET = 'TestSecretForTheLinks0';

/** Both ends of a connection that alice dialled and bob answered, after the handshake. */
async function shakeHands(): Promise<{alice: Session, bob: Session}> {
    const dialling = await Session.dial(new RoomKey(SECRET), 'alice', 'bob');
    const {answer, session: bob} = await Session.answer(new RoomKey(SECRET), 'bob', 'alice', dialling.offer);

    return {alice: await dialling.complete(answer), bob};
}

afterEach(() => jest.restoreAllMocks());

describe('Session', () => {
    it('lets both ends read each other once they shook hands', async () => {
        const {alice, bob} = await shakeHands();

        expect(await bob.open(await alice.seal({type: 'text', text: 'hello bob'}))).toEqual({type: 'text', text: 'hello bob'});
        expect(await alice.open(await bob.seal({type: 'text', text: 'hello alice'}))).toEqual({type: 'text', text: 'hello alice'});
    });

    it('exchanges an X25519 key and an ML-KEM-768 key, answered by an X25519 key and an ML-KEM-768 ciphertext', async () => {
        const room = new RoomKey(SECRET);
        const {offer} = await Session.dial(room, 'alice', 'bob');
        const {answer} = await Session.answer(room, 'bob', 'alice', offer);

        // RFC 7748: 32 byte keys. FIPS 203, table 3: a 1184 byte key and a 1088 byte ciphertext.
        expect((await room.open(offer, 'alice') as {keys: ArrayBuffer}).keys.byteLength).toBe(32 + 1184);
        expect((await room.open(answer, 'bob') as {keys: ArrayBuffer}).keys.byteLength).toBe(32 + 1088);
    });

    it('takes the ML-KEM secret to read along, so breaking X25519 is not enough', async () => {
        jest.spyOn(ml_kem768, 'decapsulate').mockReturnValueOnce(new Uint8Array(32));
        const {alice, bob} = await shakeHands();

        await expect(bob.open(await alice.seal({type: 'text', text: 'hello'}))).rejects.toThrow();
    });

    it('takes the X25519 secret to read along, so breaking ML-KEM is not enough', async () => {
        jest.spyOn(window.crypto.subtle, 'deriveBits').mockResolvedValueOnce(new ArrayBuffer(32));
        const {alice, bob} = await shakeHands();

        await expect(bob.open(await alice.seal({type: 'text', text: 'hello'}))).rejects.toThrow();
    });

    it.each([
        ['the one that dials', 0],
        ['the one that answers', 1],
    ])('works out when only one of the two browsers has X25519 built in, and %s has not', async (_, nativeCallsBefore) => {
        const generateKey = window.crypto.subtle.generateKey.bind(window.crypto.subtle);
        let calls = 0;
        // What a browser without it answers. The two ends make their keys one after the other.
        jest.spyOn(window.crypto.subtle, 'generateKey').mockImplementation((...args: Parameters<typeof generateKey>) =>
            calls++ === nativeCallsBefore
                ? Promise.reject(new DOMException('Unrecognized name.', 'NotSupportedError'))
                : generateKey(...args));
        const {alice, bob} = await shakeHands();

        expect(calls).toBe(2);
        expect(await bob.open(await alice.seal({type: 'text', text: 'hello bob'}))).toEqual({type: 'text', text: 'hello bob'});
        expect(await alice.open(await bob.seal({type: 'text', text: 'hello alice'}))).toEqual({type: 'text', text: 'hello alice'});
    });

    it('opens a packet only once, so that nobody can play it again', async () => {
        const {alice, bob} = await shakeHands();
        const sealed = await alice.seal({type: 'text', text: 'yes'});
        await bob.open(sealed);

        await expect(bob.open(sealed)).rejects.toThrow();
    });

    it('does not open a packet when one before it went missing', async () => {
        const {alice, bob} = await shakeHands();
        await alice.seal({type: 'text', text: 'do not'});
        const second = await alice.seal({type: 'text', text: 'go ahead'});

        await expect(bob.open(second)).rejects.toThrow();
    });

    it('does not open its own packets, so that nobody can send them back', async () => {
        const {alice} = await shakeHands();

        await expect(alice.open(await alice.seal({type: 'text', text: 'hello'}))).rejects.toThrow();
    });

    it('does not work out when the handshake was changed on the way, even if both ends get the same secrets', async () => {
        const room = new RoomKey(SECRET);
        const dialling = await Session.dial(room, 'alice', 'bob');
        const {answer, session: bob} = await Session.answer(room, 'bob', 'alice', dialling.offer);

        // RFC 7748 has X25519 ignore the highest bit of a public key, so this is another key with the same outcome.
        const {keys} = await room.open(answer, 'bob') as {keys: ArrayBuffer};
        new Uint8Array(keys)[31] ^= 0x80;
        const alice = await dialling.complete(await room.seal({type: 'answer', keys}, 'bob'));

        await expect(bob.open(await alice.seal({type: 'text', text: 'hello'}))).rejects.toThrow();
    });

    it('keeps what it seals from someone who has the link and recorded the handshake', async () => {
        const room = new RoomKey(SECRET);
        const dialling = await Session.dial(room, 'alice', 'bob');
        const {answer} = await Session.answer(room, 'bob', 'alice', dialling.offer);
        const {session: eavesdropper} = await Session.answer(room, 'bob', 'alice', dialling.offer);
        const sealed = await (await dialling.complete(answer)).seal({type: 'text', text: 'the meeting is at noon'});

        await expect(room.open(sealed, 'alice')).rejects.toThrow();
        await expect(eavesdropper.open(sealed)).rejects.toThrow();
    });

    it('keeps the bytes of a file chunk as they are, also when they arrive as a view of a buffer', async () => {
        const {alice, bob} = await shakeHands();
        const chunk = Uint8Array.from([0, 1, 2, 250, 255]).buffer;

        const opened = await bob.open(new Uint8Array(await alice.seal({type: 'file-chunk', fileId: 'file-1', chunkIndex: 3, chunk})));

        expect(opened).toMatchObject({type: 'file-chunk', fileId: 'file-1', chunkIndex: 3});
        expect(Array.from(new Uint8Array((opened as {chunk: ArrayBuffer}).chunk))).toEqual([0, 1, 2, 250, 255]);
    });

    it('does not open what was changed on the way', async () => {
        const {alice, bob} = await shakeHands();
        const sealed = new Uint8Array(await alice.seal({type: 'text', text: 'hello'}));
        sealed[0] ^= 1;

        await expect(bob.open(sealed)).rejects.toThrow();
    });

    it('does not answer an offer from someone without the link, or in someone else’s name', async () => {
        const stranger = await Session.dial(new RoomKey(), 'alice', 'bob');
        const mallory = await Session.dial(new RoomKey(SECRET), 'mallory', 'bob');

        await expect(Session.answer(new RoomKey(SECRET), 'bob', 'alice', stranger.offer)).rejects.toThrow();
        await expect(Session.answer(new RoomKey(SECRET), 'bob', 'alice', mallory.offer)).rejects.toThrow();
    });

    it('does not take an offer for an answer', async () => {
        const room = new RoomKey(SECRET);
        const dialling = await Session.dial(room, 'alice', 'bob');
        const {offer} = await Session.dial(room, 'bob', 'alice');

        await expect(dialling.complete(offer)).rejects.toThrow('Expected an answer');
    });
});
