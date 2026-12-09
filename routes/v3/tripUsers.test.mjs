import { jest } from "@jest/globals";

// --- Mock the DB-dependent services ---
// All functions the v3 tripUsers route and the passport strategy touch go here.
const mockTripService = {
    getTrip: jest.fn(),
};

const mockTripUserService = {
    getTripUserByToken: jest.fn(),
    getTripUserById: jest.fn(),
    rotateTripUserToken: jest.fn(),
    addSeatsToTrip: jest.fn(),
};

const mockTripUserModel = {
    find: jest.fn(),
};

jest.unstable_mockModule("../../services/tripService.mjs", () => mockTripService);
jest.unstable_mockModule("../../services/tripUserService.mjs", () => mockTripUserService);
jest.unstable_mockModule("../../models/tripUserModel.mjs", () => ({ default: mockTripUserModel }));

// --- Build the test app ---
const { encodeId } = await import("../../services/idEncoderService.mjs");

let app, server, baseUrl;

beforeAll(async () => {
    const express = (await import("express")).default;
    const passport = (await import("passport")).default;
    const { HeaderAPIKeyStrategy } = await import("passport-headerapikey");
    const AnonymousStrategy = (await import("passport-anonymous")).default;
    const { getTripUserByToken } = await import("../../services/tripUserService.mjs");
    const { handleError } = await import("../../middlewares/errorMiddleware.mjs");
    const tripUsersRouter = (await import("./tripUsers.mjs")).default;

    passport.use(
        "user-token",
        new HeaderAPIKeyStrategy(
            { header: "x-user-token", prefix: "" },
            false,
            async (token, done) => {
                const user = await getTripUserByToken(token);
                if (user) return done(null, user);
                return done(null, false, { message: "Invalid token" });
            }
        )
    );
    passport.use(new AnonymousStrategy());

    app = express();
    app.use(express.json());
    app.use(passport.initialize());
    app.use(tripUsersRouter);
    app.use(handleError);

    server = app.listen(0);
    baseUrl = `http://localhost:${server.address().port}`;
});

afterAll(async () => {
    await new Promise((r) => server.close(r));
});

// Helper: a fake trip-like object
const fakeTrip = (overrides = {}) => ({
    _id: "trip123",
    name: "Summer",
    users: ["member1", "member2"],
    isPrivate: false,
    ...overrides,
});

const memberUser = { _id: "member1", name: "Alice", token: "tok-alice" };
const strangerUser = { _id: "stranger", name: "Stranger", token: "tok-stranger" };

describe("POST /trips/:tripId/users/:tripUserId/rotate-token (seat owner only)", () => {
    const encoded = encodeId("trip123");

    beforeEach(() => {
        jest.clearAllMocks();
    });

    test("seat owner rotates their own token (200)", async () => {
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce(memberUser);
        mockTripUserService.rotateTripUserToken.mockResolvedValueOnce("new-tok-alice");

        const res = await fetch(`${baseUrl}/trips/${encoded}/users/member1/rotate-token`, {
            method: "POST",
            headers: { "x-user-token": "tok-alice" },
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.token).toBe("new-tok-alice");
        expect(mockTripUserService.rotateTripUserToken).toHaveBeenCalledWith("member1");
    });

    test("member cannot rotate another member's token (403)", async () => {
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce(memberUser);

        const res = await fetch(`${baseUrl}/trips/${encoded}/users/member2/rotate-token`, {
            method: "POST",
            headers: { "x-user-token": "tok-alice" },
        });
        expect(res.status).toBe(403);
        const body = await res.json();
        expect(body.message).toBe("Only the seat owner can perform this action");
        expect(mockTripUserService.rotateTripUserToken).not.toHaveBeenCalled();
    });

    test("member cannot rotate a seat outside the trip (403)", async () => {
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce(memberUser);

        const res = await fetch(`${baseUrl}/trips/${encoded}/users/outsider/rotate-token`, {
            method: "POST",
            headers: { "x-user-token": "tok-alice" },
        });
        expect(res.status).toBe(403);
        expect(mockTripUserService.rotateTripUserToken).not.toHaveBeenCalled();
    });

    test("non-member cannot rotate any seat (403)", async () => {
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce(strangerUser);

        const res = await fetch(`${baseUrl}/trips/${encoded}/users/member1/rotate-token`, {
            method: "POST",
            headers: { "x-user-token": "tok-stranger" },
        });
        expect(res.status).toBe(403);
        expect(mockTripUserService.rotateTripUserToken).not.toHaveBeenCalled();
    });

    test("anonymous cannot rotate a token (401)", async () => {
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());

        const res = await fetch(`${baseUrl}/trips/${encoded}/users/member1/rotate-token`, {
            method: "POST",
        });
        expect(res.status).toBe(401);
        expect(mockTripUserService.rotateTripUserToken).not.toHaveBeenCalled();
    });
});

describe("PUT /trips/:tripId/users/:tripUserId (consent)", () => {
    const encoded = encodeId("trip123");

    // Relative date: the server clamps any consent date in the future
    const ACCEPTED_AT = new Date(Date.now() - 24 * 3600 * 1000);
    const ACCEPTED_ISO = ACCEPTED_AT.toISOString();

    // Plain object on purpose: the route returns the saved seat as is, and the
    // `consent` view is derived by the model serialization (covered by
    // services/tripUserService.test.mjs), not here.
    const fakeSeat = (overrides = {}) => ({
        _id: "member1",
        name: "Alice",
        avatar: "img",
        restrictions: [],
        save: jest.fn(async function () { return this; }),
        ...overrides,
    });

    const put = (body) => fetch(`${baseUrl}/trips/${encoded}/users/member1`, {
        method: "PUT",
        headers: { "Content-Type": "application/json", "x-user-token": "tok-alice" },
        body: JSON.stringify(body),
    });

    beforeEach(() => {
        jest.clearAllMocks();
        mockTripService.getTrip.mockResolvedValue(fakeTrip());
        mockTripUserService.getTripUserByToken.mockResolvedValue(memberUser);
    });

    test("records the restrictions consent sent by the settings screen", async () => {
        const seat = fakeSeat();
        mockTripUserService.getTripUserById.mockResolvedValueOnce(seat);

        const consent = { restrictions: { version: "1", acceptedAt: ACCEPTED_ISO } };
        const res = await put({ name: "Alice", avatar: "img", restrictions: ["halal"], consent });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.restrictions).toEqual(["halal"]);
        expect(body.consent.restrictions.version).toBe("1");
        expect(body.consent.restrictions.acceptedAt).toBe(ACCEPTED_ISO);
        expect(body.consent.restrictions.revokedAt).toBeNull();
        expect(seat.save).toHaveBeenCalled();
    });

    test("withdrawal empties the restrictions and dates the removal", async () => {
        const seat = fakeSeat({
            restrictions: ["halal"],
            consent: {
                restrictions: {
                    version: "1",
                    acceptedAt: ACCEPTED_AT,
                    revokedAt: null,
                },
            },
        });
        mockTripUserService.getTripUserById.mockResolvedValueOnce(seat);

        // relative date: the server clamps anything in the future
        const revokedAt = new Date(Date.now() - 60 * 1000).toISOString();

        const res = await put({
            name: "Alice",
            avatar: "img",
            restrictions: [],
            consent: { restrictions: { version: "1", revokedAt } },
        });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.restrictions).toEqual([]);
        expect(new Date(body.consent.restrictions.revokedAt).toISOString()).toBe(revokedAt);
        // the acceptance date is the proof and must not move
        expect(new Date(body.consent.restrictions.acceptedAt).toISOString()).toBe(ACCEPTED_ISO);
    });

    test("resending the same consent does not move the acceptance date (client round-trip)", async () => {
        const seat = fakeSeat({
            consent: {
                restrictions: {
                    version: "1",
                    acceptedAt: ACCEPTED_AT,
                    revokedAt: null,
                },
            },
        });
        mockTripUserService.getTripUserById.mockResolvedValueOnce(seat);

        const res = await put({
            name: "Alice",
            avatar: "img",
            restrictions: ["halal"],
            consent: { restrictions: { version: "1", acceptedAt: ACCEPTED_ISO, revokedAt: null } },
        });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(new Date(body.consent.restrictions.acceptedAt).toISOString()).toBe(ACCEPTED_ISO);
    });

    test("without consent in the body the consent is left untouched (older clients)", async () => {
        const seat = fakeSeat({
            consent: {
                cgu: {
                    version: "1",
                    acceptedAt: ACCEPTED_AT,
                    revokedAt: null,
                },
            },
        });
        mockTripUserService.getTripUserById.mockResolvedValueOnce(seat);

        const res = await put({ name: "Alice", avatar: "img", restrictions: ["halal"] });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.consent.cgu.version).toBe("1");
        expect(body.consent.cgu.revokedAt).toBeNull();
    });

    test("a withdrawal-only consent records nothing (no empty consent object)", async () => {
        const seat = fakeSeat();
        mockTripUserService.getTripUserById.mockResolvedValueOnce(seat);

        const revokedAt = new Date(Date.now() - 60 * 1000).toISOString();

        const res = await put({
            name: "Alice",
            avatar: "img",
            restrictions: [],
            consent: { restrictions: { version: "1", revokedAt } },
        });

        expect(res.status).toBe(200);
        const body = await res.json();
        // withdrawing a scope the seat never accepted is a no-op: storing `{}`
        // here would break the "absence means never asked" invariant
        expect(body.consent).toBeUndefined();
        expect(seat.consent).toBeUndefined();
    });

    test("an empty consent object leaves the field absent", async () => {
        const seat = fakeSeat();
        mockTripUserService.getTripUserById.mockResolvedValueOnce(seat);

        const res = await put({ name: "Alice", avatar: "img", restrictions: [], consent: {} });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.consent).toBeUndefined();
        expect(seat.consent).toBeUndefined();
    });

    test("a member cannot record a consent on a seat they do not hold (403)", async () => {
        // pre-stamping a free seat would let the next claimant replay onto a forged
        // record; overwriting a member's record would move their acceptance date
        const res = await fetch(`${baseUrl}/trips/${encoded}/users/member2`, {
            method: "PUT",
            headers: { "Content-Type": "application/json", "x-user-token": "tok-alice" },
            body: JSON.stringify({
                name: "Bob",
                avatar: "pic",
                restrictions: [],
                consent: { cgu: { version: "1", acceptedAt: ACCEPTED_ISO } },
            }),
        });

        expect(res.status).toBe(403);
        // refused before the seat is even loaded
        expect(mockTripUserService.getTripUserById).not.toHaveBeenCalled();
    });

    test("a member cannot write on another seat, consent or not (403)", async () => {
        // restrictions are art. 9 data too: a member must not be able to fill a seat
        // nobody holds, nor edit the seat of someone else
        const seat = fakeSeat({ _id: "member2", name: "Bob" });
        mockTripUserService.getTripUserById.mockResolvedValueOnce(seat);

        const res = await fetch(`${baseUrl}/trips/${encoded}/users/member2`, {
            method: "PUT",
            headers: { "Content-Type": "application/json", "x-user-token": "tok-alice" },
            body: JSON.stringify({ name: "Bobby", avatar: "pic", restrictions: ["halal"] }),
        });

        expect(res.status).toBe(403);
        expect(seat.name).toBe("Bob");
        expect(seat.restrictions).toEqual([]);
        expect(seat.save).not.toHaveBeenCalled();
    });

    test("a future acceptance date is clamped on this path too", async () => {
        const seat = fakeSeat();
        mockTripUserService.getTripUserById.mockResolvedValueOnce(seat);

        // a hostile or wrong device clock must not date the acceptance in the future
        const before = Date.now();
        const res = await put({
            name: "Alice",
            avatar: "img",
            restrictions: ["halal"],
            consent: { restrictions: { version: "1", acceptedAt: new Date(before + 48 * 3600 * 1000).toISOString() } },
        });

        expect(res.status).toBe(200);
        const body = await res.json();
        expect(new Date(body.consent.restrictions.acceptedAt).getTime()).toBeGreaterThanOrEqual(before);
        expect(new Date(body.consent.restrictions.acceptedAt).getTime()).toBeLessThanOrEqual(Date.now());
    });

    test("a numeric version is rejected (422) even though mongoose would cast it", async () => {
        const seat = fakeSeat();
        mockTripUserService.getTripUserById.mockResolvedValueOnce(seat);

        const res = await put({
            name: "Alice",
            avatar: "img",
            restrictions: [],
            consent: { cgu: { version: 1, acceptedAt: ACCEPTED_ISO } },
        });

        expect(res.status).toBe(422);
        expect(seat.consent).toBeUndefined();
        expect(seat.save).not.toHaveBeenCalled();
    });

    test("an unknown scope is rejected (422) and nothing is saved", async () => {
        const seat = fakeSeat();
        mockTripUserService.getTripUserById.mockResolvedValueOnce(seat);

        const res = await put({
            name: "Alice",
            avatar: "img",
            restrictions: [],
            consent: { cgv: { version: "1", acceptedAt: ACCEPTED_ISO } },
        });

        expect(res.status).toBe(422);
        expect(seat.save).not.toHaveBeenCalled();
    });
});
