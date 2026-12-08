import { jest } from "@jest/globals";
import { InvalidError } from "../../utils/errors.mjs";

// --- Mock the DB-dependent services ---
// All functions the v3 trips route and the passport strategy touch go here.
const mockTripUserService = {
    createTripUsers: jest.fn(),
    getTripUserByToken: jest.fn(),
    getTripUserById: jest.fn(),
    addSeatsToTrip: jest.fn(),
    rotateTripUserToken: jest.fn(),
    claimSeat: jest.fn(),
    releaseSeat: jest.fn(),
    switchSeat: jest.fn(),
    setConsent: jest.fn(),
    getClaimedSeatIds: jest.fn(async (ids = []) => new Set(ids.map(String))),
};

const mockTripService = {
    getTrip: jest.fn(),
    createTrip: jest.fn(),
    deleteTrip: jest.fn(),
    updateTrip: jest.fn(),
    dashboard: jest.fn(),
    batchHydrate: jest.fn(),
};

const mockJoinTokenService = {
    generateJoinToken: jest.fn(),
    verifyJoinToken: jest.fn(),
};

const mockTripUserModel = {
    find: jest.fn(),
};

jest.unstable_mockModule("../../services/tripService.mjs", () => mockTripService);
jest.unstable_mockModule("../../services/tripUserService.mjs", () => mockTripUserService);
jest.unstable_mockModule("../../services/joinTokenService.mjs", () => mockJoinTokenService);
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
    const tripsRouter = (await import("./trips.mjs")).default;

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
    app.use("/trips", tripsRouter);
    app.use(handleError);

    server = app.listen(0);
    baseUrl = `http://localhost:${server.address().port}`;
});

afterAll(async () => {
    await new Promise((r) => server.close(r));
});

// Helper: what the route hands to the service once the payload is normalized
// (version trimmed, dates turned into Date objects, revokedAt defaulted to null).
const normalizedConsent = (scope, acceptedAt) => ({
    [scope]: { version: "1", acceptedAt, revokedAt: null },
});

// Relative date: the route clamps anything in the future
const ACCEPTED_AT = new Date(Date.now() - 24 * 3600 * 1000);
const ACCEPTED = { acceptedAt: ACCEPTED_AT.toISOString() };

// Helper: a fake trip-like object
const fakeTrip = (overrides = {}) => ({
    _id: "trip123",
    name: "Summer",
    users: ["member1", "member2"],
    isPrivate: false,
    encodedId: "enc-trip123-stable",
    toObject() { return { ...this, ...overrides }; },
    populate: async function () { return this; },
    ...overrides,
});

const fakePrivateTrip = (overrides = {}) => fakeTrip({ isPrivate: true, ...overrides });

const memberUser = { _id: "member1", name: "Alice", token: "tok-alice" };
const strangerUser = { _id: "stranger", name: "Stranger", token: "tok-stranger" };


describe("POST /trips (create — no auth, bootstrap)", () => {

    test("creates a trip, auto-claims first seat, returns seats + credentials", async () => {
        const fakeUsers = [
            { _id: "member1", name: "Alice", avatar: "img1" },
            { _id: "member2", name: "Bob", avatar: "img2" },
        ];
        mockTripUserService.createTripUsers.mockResolvedValueOnce(fakeUsers);
        mockTripService.createTrip.mockResolvedValueOnce(fakeTrip());
        mockTripUserService.claimSeat.mockResolvedValueOnce({
            _id: "member1", name: "Alice", token: "tok-alice-43chars-aaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        });

        const res = await fetch(`${baseUrl}/trips`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                name: "Summer",
                users: [{ name: "Alice" }, { name: "Bob" }],
            }),
        });

        expect(res.status).toBe(201);
        const body = await res.json();
        expect(body.name).toBe("Summer");
        expect(body.encodedId).toBeDefined();
        expect(body.seats).toHaveLength(2);
        expect(body.seats[0].token).toBeUndefined();
        expect(body.credentials._id).toBe("member1");
        expect(body.credentials.token).toBe("tok-alice-43chars-aaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    });

    test("rejects trip with 0 users (422)", async () => {
        const res = await fetch(`${baseUrl}/trips`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: "Empty", users: [] }),
        });
        expect(res.status).toBe(422);
    });

    test("rejects trip with more than 20 users (422)", async () => {
        const users = Array.from({ length: 21 }, (_, i) => ({ name: `User${i}` }));
        const res = await fetch(`${baseUrl}/trips`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: "Big", users }),
        });
        expect(res.status).toBe(422);
    });

    test("records the global consent on the creator's seat only", async () => {
        mockTripUserService.createTripUsers.mockResolvedValueOnce([
            { _id: "member1", name: "Alice" },
            { _id: "member2", name: "Bob" },
        ]);
        mockTripService.createTrip.mockResolvedValueOnce(fakeTrip());
        mockTripUserService.claimSeat.mockResolvedValueOnce({ _id: "member1", name: "Alice", token: "tok-alice" });

        const res = await fetch(`${baseUrl}/trips`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                name: "Summer",
                users: [{ name: "Alice" }, { name: "Bob" }],
                consent: { cgu: { version: "1", ...ACCEPTED } },
            }),
        });

        expect(res.status).toBe(201);
        const [seats] = mockTripUserService.createTripUsers.mock.calls.at(-1);
        expect(seats[0].consent.cgu.version).toBe("1");
        expect(seats[0].consent.cgu.acceptedAt).toEqual(ACCEPTED_AT);
        expect(seats[1].consent).toBeUndefined();
        // the trip document itself never carries the consent
        expect(mockTripService.createTrip.mock.calls.at(-1)[0].consent).toBeUndefined();
    });

    test("without consent in the body, seats are created untouched (older clients)", async () => {
        mockTripUserService.createTripUsers.mockResolvedValueOnce([{ _id: "member1", name: "Alice" }]);
        mockTripService.createTrip.mockResolvedValueOnce(fakeTrip());
        mockTripUserService.claimSeat.mockResolvedValueOnce({ _id: "member1", name: "Alice", token: "tok-alice" });

        const res = await fetch(`${baseUrl}/trips`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: "Summer", users: [{ name: "Alice" }] }),
        });

        expect(res.status).toBe(201);
        const [seats] = mockTripUserService.createTripUsers.mock.calls.at(-1);
        expect(seats[0].consent).toBeUndefined();
    });

    test("rejects a consent on a seat entry — only the creator's seat gets one (422)", async () => {
        mockTripUserService.createTripUsers.mockClear();

        const res = await fetch(`${baseUrl}/trips`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                name: "Summer",
                users: [{ name: "Alice" }, { name: "Bob", consent: { cgu: { version: "1" } } }],
            }),
        });

        expect(res.status).toBe(422);
        // a creator must not be able to pre-stamp a consent on someone else's seat
        expect(mockTripUserService.createTripUsers).not.toHaveBeenCalled();
    });

    test("rejects an invalid consent before creating any seat (422)", async () => {
        mockTripUserService.createTripUsers.mockClear();

        const res = await fetch(`${baseUrl}/trips`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                name: "Summer",
                users: [{ name: "Alice" }],
                consent: { cgv: { version: "1" } },
            }),
        });

        expect(res.status).toBe(422);
        expect(mockTripUserService.createTripUsers).not.toHaveBeenCalled();
    });
});


describe("GET /trips/:tripId (read access)", () => {

    test("public trip: readable without auth (200)", async () => {
        const encoded = encodeId("trip123");
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());

        const res = await fetch(`${baseUrl}/trips/${encoded}`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.name).toBe("Summer");
    });

    test("public trip: readable with any valid token (200)", async () => {
        const encoded = encodeId("trip123");
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce({
            _id: "stranger", name: "Stranger", token: "tok-stranger",
        });
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());

        const res = await fetch(`${baseUrl}/trips/${encoded}`, {
            headers: { "x-user-token": "tok-stranger" },
        });
        expect(res.status).toBe(200);
    });

    test("private trip: returns 403 without auth", async () => {
        const encoded = encodeId("trip123");
        mockTripService.getTrip.mockResolvedValueOnce(fakePrivateTrip());

        const res = await fetch(`${baseUrl}/trips/${encoded}`);
        expect(res.status).toBe(403);
    });

    test("private trip: returns 403 when not a member", async () => {
        const encoded = encodeId("trip123");
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce({
            _id: "stranger", name: "Stranger", token: "tok-stranger",
        });
        mockTripService.getTrip.mockResolvedValueOnce(fakePrivateTrip());

        const res = await fetch(`${baseUrl}/trips/${encoded}`, {
            headers: { "x-user-token": "tok-stranger" },
        });
        expect(res.status).toBe(403);
    });

    test("private trip: readable when authenticated member (200)", async () => {
        const encoded = encodeId("trip123");
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce({
            _id: "member1", name: "Alice", token: "tok-alice",
        });
        mockTripService.getTrip.mockResolvedValueOnce(fakePrivateTrip());

        const res = await fetch(`${baseUrl}/trips/${encoded}`, {
            headers: { "x-user-token": "tok-alice" },
        });
        expect(res.status).toBe(200);
    });

    test("returns 422 on tampered encoded id", async () => {
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce({
            _id: "member1", name: "Alice", token: "tok-alice",
        });
        const res = await fetch(`${baseUrl}/trips/garbage-id`, {
            headers: { "x-user-token": "tok-alice" },
        });
        expect(res.status).toBe(422);
    });
});


describe("DELETE /trips/:tripId (auth + membership)", () => {

    test("returns 401 without auth", async () => {
        const encoded = encodeId("trip123");
        const res = await fetch(`${baseUrl}/trips/${encoded}`, { method: "DELETE" });
        expect(res.status).toBe(401);
    });

    test("deletes trip when authenticated member", async () => {
        const encoded = encodeId("trip123");
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce({
            _id: "member1", name: "Alice", token: "tok-alice",
        });
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());
        mockTripService.deleteTrip.mockResolvedValueOnce();

        const res = await fetch(`${baseUrl}/trips/${encoded}`, {
            method: "DELETE",
            headers: { "x-user-token": "tok-alice" },
        });
        expect(res.status).toBe(204);
    });

    test("returns 403 when not a member", async () => {
        const encoded = encodeId("trip123");
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce({
            _id: "stranger", name: "Stranger", token: "tok-stranger",
        });
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());

        const res = await fetch(`${baseUrl}/trips/${encoded}`, {
            method: "DELETE",
            headers: { "x-user-token": "tok-stranger" },
        });
        expect(res.status).toBe(403);
    });
});


describe("GET /trips/:tripId (seat occupancy)", () => {

    test("users carry claimed=true only for taken seats", async () => {
        const encoded = encodeId("trip123");
        mockTripService.getTrip.mockResolvedValueOnce(
            fakeTrip({ users: [{ _id: "member1", name: "Alice" }, { _id: "member2", name: "Bob" }] })
        );
        mockTripUserService.getClaimedSeatIds.mockResolvedValueOnce(new Set(["member1"]));

        const res = await fetch(`${baseUrl}/trips/${encoded}`);
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.users).toHaveLength(2);
        expect(body.users.find((u) => u.name === "Alice").claimed).toBe(true);
        expect(body.users.find((u) => u.name === "Bob").claimed).toBe(false);
        expect(mockTripUserService.getClaimedSeatIds).toHaveBeenCalledWith(["member1", "member2"]);
    });

    test("claimed is derived from getClaimedSeatIds (the service answer wins)", async () => {
        const encoded = encodeId("trip123");
        mockTripService.getTrip.mockResolvedValueOnce(
            fakeTrip({ users: [{ _id: "member1", name: "Alice", token: "should-not-leak" }] })
        );
        mockTripUserService.getClaimedSeatIds.mockResolvedValueOnce(new Set(["member1"]));

        const res = await fetch(`${baseUrl}/trips/${encoded}`);
        expect(res.status).toBe(200);
        const user = (await res.json()).users[0];
        expect(user.claimed).toBe(true);
        expect(mockTripUserService.getClaimedSeatIds).toHaveBeenCalledWith(["member1"]);
    });
});

describe("PUT /trips/:tripId (auth + membership)", () => {

    test("updates and returns users with claimed flags", async () => {
        const encoded = encodeId("trip123");
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce(memberUser);
        const trip = fakeTrip();
        trip.populate = async function () {
            this.users = [{ _id: "member1", name: "Alice" }, { _id: "member2", name: "Bob" }];
            return this;
        };
        mockTripService.getTrip.mockResolvedValueOnce(trip);
        mockTripService.updateTrip.mockResolvedValueOnce(trip);
        mockTripUserService.getClaimedSeatIds.mockResolvedValueOnce(new Set(["member2"]));

        const res = await fetch(`${baseUrl}/trips/${encoded}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json", "x-user-token": "tok-alice" },
            body: JSON.stringify({ name: "Renamed" }),
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.name).toBe("Summer");
        expect(body.users.find((u) => u.name === "Alice").claimed).toBe(false);
        expect(body.users.find((u) => u.name === "Bob").claimed).toBe(true);
    });
});

describe("POST /trips/batch (delegates to tripService.batchHydrate)", () => {

    test("returns the trips hydrated by the service", async () => {
        mockTripService.batchHydrate.mockResolvedValueOnce([
            { _id: "pub1", name: "Public", isPrivate: false },
        ]);

        const res = await fetch(`${baseUrl}/trips/batch`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                trips: [{ id: "any" }, { id: "other", token: "tok" }],
            }),
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.trips).toHaveLength(1);
        expect(body.trips[0].name).toBe("Public");
        expect(mockTripService.batchHydrate).toHaveBeenCalledWith([
            { id: "any" },
            { id: "other", token: "tok" },
        ]);
    });

    test("propagates the service validation error (422)", async () => {
        mockTripService.batchHydrate.mockRejectedValueOnce(
            new InvalidError("Cannot fetch trips: `trips` must be a non-empty array")
        );

        const res = await fetch(`${baseUrl}/trips/batch`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({}),
        });
        expect(res.status).toBe(422);
    });
});


describe("POST /trips/:tripId/share", () => {

    test("private trip: returns joinToken (member only)", async () => {
        const encoded = encodeId("trip123");
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce(memberUser);
        mockTripService.getTrip.mockResolvedValueOnce(fakePrivateTrip());
        mockJoinTokenService.generateJoinToken.mockResolvedValueOnce("mock-join-token");

        const res = await fetch(`${baseUrl}/trips/${encoded}/share`, {
            method: "POST",
            headers: { "x-user-token": "tok-alice" },
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.type).toBe("joinToken");
        expect(body.value).toBe("mock-join-token");
    });

    test("public trip: returns joinToken (universal token)", async () => {
        const encoded = encodeId("trip123");
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce(memberUser);
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());
        mockJoinTokenService.generateJoinToken.mockResolvedValueOnce("mock-join-token");

        const res = await fetch(`${baseUrl}/trips/${encoded}/share`, {
            method: "POST",
            headers: { "x-user-token": "tok-alice" },
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.type).toBe("joinToken");
        expect(body.value).toBe("mock-join-token");
    });

    test("non-member gets 403", async () => {
        const encoded = encodeId("trip123");
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce(strangerUser);
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());

        const res = await fetch(`${baseUrl}/trips/${encoded}/share`, {
            method: "POST",
            headers: { "x-user-token": "tok-stranger" },
        });
        expect(res.status).toBe(403);
    });
});


describe("POST /trips/:tripId/join", () => {

    test("private trip: claims a free seat with valid joinToken (200)", async () => {
        const encoded = encodeId("trip123");
        mockTripService.getTrip.mockResolvedValueOnce(fakePrivateTrip());
        mockJoinTokenService.verifyJoinToken.mockResolvedValueOnce({ sub: "trip123", role: "join" });
        mockTripUserService.claimSeat.mockResolvedValueOnce({
            _id: "member2", name: "Bob", avatar: "pic", token: "tok-bob",
        });

        const res = await fetch(`${baseUrl}/trips/${encoded}/join`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ joinToken: "valid-token", tripUserId: "member2" }),
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.user._id).toBe("member2");
        expect(body.token).toBe("tok-bob");
    });

    test("private trip: 403 without joinToken", async () => {
        const encoded = encodeId("trip123");
        mockTripService.getTrip.mockResolvedValueOnce(fakePrivateTrip());

        const res = await fetch(`${baseUrl}/trips/${encoded}/join`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ tripUserId: "member2" }),
        });
        expect(res.status).toBe(403);
    });

    test("private trip: 403 when seat already taken (claimSeat returns null)", async () => {
        const encoded = encodeId("trip123");
        mockTripService.getTrip.mockResolvedValueOnce(fakePrivateTrip());
        mockJoinTokenService.verifyJoinToken.mockResolvedValueOnce({ sub: "trip123", role: "join" });
        mockTripUserService.claimSeat.mockResolvedValueOnce(null);

        const res = await fetch(`${baseUrl}/trips/${encoded}/join`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ joinToken: "valid-token", tripUserId: "member1" }),
        });
        expect(res.status).toBe(403);
    });

    test("public trip: claim existing free seat (200)", async () => {
        const encoded = encodeId("trip123");
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());
        mockTripUserService.claimSeat.mockResolvedValueOnce({
            _id: "member2", name: "Bob", avatar: "pic", token: "tok-bob",
        });

        const res = await fetch(`${baseUrl}/trips/${encoded}/join`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ tripUserId: "member2" }),
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.token).toBe("tok-bob");
    });

    test("public trip: create a new seat (200)", async () => {
        const encoded = encodeId("trip123");
        const trip = { ...fakeTrip(), save: async () => {} };
        mockTripService.getTrip.mockResolvedValueOnce(trip);
        mockTripUserService.addSeatsToTrip.mockResolvedValueOnce([{
            _id: "newuser", name: "Charlie", avatar: "avatar",
        }]);
        mockTripUserService.claimSeat.mockResolvedValueOnce({
            _id: "newuser", name: "Charlie", avatar: "avatar", token: "tok-charlie",
        });

        const res = await fetch(`${baseUrl}/trips/${encoded}/join`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: "Charlie" }),
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.user.name).toBe("Charlie");
        expect(body.token).toBe("tok-charlie");
    });

    test("public trip: member switches seat atomically (200)", async () => {
        const encoded = encodeId("trip123");
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce(memberUser);
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());
        mockTripUserService.switchSeat.mockResolvedValueOnce({
            _id: "member2", name: "Bob", avatar: "pic", token: "tok-bob",
        });
        mockTripUserService.claimSeat.mockClear();
        mockTripUserService.releaseSeat.mockClear();

        const res = await fetch(`${baseUrl}/trips/${encoded}/join`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-user-token": "tok-alice" },
            body: JSON.stringify({ tripUserId: "member2" }),
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.user._id).toBe("member2");
        expect(body.token).toBe("tok-bob");
        expect(mockTripUserService.switchSeat).toHaveBeenCalledWith("member1", "member2", { consent: null });
        expect(mockTripUserService.claimSeat).not.toHaveBeenCalled();
        expect(mockTripUserService.releaseSeat).not.toHaveBeenCalled();
    });

    test("public trip: seat switch keeps the old seat when the new one is taken (403)", async () => {
        const encoded = encodeId("trip123");
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce(memberUser);
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());
        mockTripUserService.switchSeat.mockResolvedValueOnce(null);

        const res = await fetch(`${baseUrl}/trips/${encoded}/join`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-user-token": "tok-alice" },
            body: JSON.stringify({ tripUserId: "member2" }),
        });
        expect(res.status).toBe(403);
        expect(mockTripUserService.switchSeat).toHaveBeenCalledWith("member1", "member2", { consent: null });
    });

    test("private trip: member switches seat without joinToken (200)", async () => {
        const encoded = encodeId("trip123");
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce(memberUser);
        mockTripService.getTrip.mockResolvedValueOnce(fakePrivateTrip());
        mockTripUserService.switchSeat.mockResolvedValueOnce({
            _id: "member2", name: "Bob", avatar: "pic", token: "tok-bob",
        });
        mockJoinTokenService.verifyJoinToken.mockClear();

        const res = await fetch(`${baseUrl}/trips/${encoded}/join`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-user-token": "tok-alice" },
            body: JSON.stringify({ tripUserId: "member2" }),
        });
        expect(res.status).toBe(200);
        expect(mockTripUserService.switchSeat).toHaveBeenCalledWith("member1", "member2", { consent: null });
        expect(mockJoinTokenService.verifyJoinToken).not.toHaveBeenCalled();
    });

    test("member claiming own seat: no-op, echoes current identity (200)", async () => {
        const encoded = encodeId("trip123");
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce(memberUser);
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());
        mockTripUserService.claimSeat.mockClear();
        mockTripUserService.switchSeat.mockClear();

        const res = await fetch(`${baseUrl}/trips/${encoded}/join`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-user-token": "tok-alice" },
            body: JSON.stringify({ tripUserId: "member1" }),
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.user._id).toBe("member1");
        expect(body.token).toBe("tok-alice");
        expect(mockTripUserService.claimSeat).not.toHaveBeenCalled();
        expect(mockTripUserService.switchSeat).not.toHaveBeenCalled();
    });

    test("public trip: member creates a new seat and switches to it (200)", async () => {
        const encoded = encodeId("trip123");
        const trip = { ...fakeTrip(), save: async () => {} };
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce(memberUser);
        mockTripService.getTrip.mockResolvedValueOnce(trip);
        mockTripUserService.addSeatsToTrip.mockResolvedValueOnce([{
            _id: "newuser", name: "Charlie", avatar: "avatar",
        }]);
        mockTripUserService.switchSeat.mockResolvedValueOnce({
            _id: "newuser", name: "Charlie", avatar: "avatar", token: "tok-charlie",
        });

        const res = await fetch(`${baseUrl}/trips/${encoded}/join`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-user-token": "tok-alice" },
            body: JSON.stringify({ name: "Charlie" }),
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.user.name).toBe("Charlie");
        expect(mockTripUserService.switchSeat).toHaveBeenCalledWith("member1", "newuser", { consent: null });
    });

    test("public trip: a seat created by join records the consent in the same claim", async () => {
        const encoded = encodeId("trip123");
        const trip = { ...fakeTrip(), save: async () => {} };
        mockTripService.getTrip.mockResolvedValueOnce(trip);
        mockTripUserService.addSeatsToTrip.mockResolvedValueOnce([{
            _id: "newuser", name: "Charlie", avatar: "avatar",
        }]);
        mockTripUserService.claimSeat.mockResolvedValueOnce({
            _id: "newuser", name: "Charlie", avatar: "avatar", token: "tok-charlie",
        });
        mockTripUserService.setConsent.mockClear();

        const consent = { cgu: { version: "1", ...ACCEPTED } };
        const res = await fetch(`${baseUrl}/trips/${encoded}/join`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name: "Charlie", consent }),
        });

        expect(res.status).toBe(200);
        // third call site of the claim: the new seat must get the consent too
        expect(mockTripUserService.claimSeat).toHaveBeenCalledWith("newuser", { consent: normalizedConsent("cgu", ACCEPTED_AT) });
        expect(mockTripUserService.setConsent).not.toHaveBeenCalled();
    });

    test("member calling join with no target seat: echoes current identity (200)", async () => {
        const encoded = encodeId("trip123");
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce(memberUser);
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());

        const res = await fetch(`${baseUrl}/trips/${encoded}/join`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-user-token": "tok-alice" },
            body: JSON.stringify({}),
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.user._id).toBe("member1");
        expect(body.token).toBe("tok-alice");
        expect(body.anonymous).toBeUndefined();
    });

    test("token from another trip is ignored — claims like a new user (200)", async () => {
        const encoded = encodeId("trip123");
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce(strangerUser);
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());
        mockTripUserService.claimSeat.mockResolvedValueOnce({
            _id: "member2", name: "Bob", avatar: "pic", token: "tok-bob",
        });
        mockTripUserService.switchSeat.mockClear();

        const res = await fetch(`${baseUrl}/trips/${encoded}/join`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-user-token": "tok-stranger" },
            body: JSON.stringify({ tripUserId: "member2" }),
        });
        expect(res.status).toBe(200);
        expect(mockTripUserService.claimSeat).toHaveBeenCalledWith("member2", { consent: null });
        expect(mockTripUserService.switchSeat).not.toHaveBeenCalled();
    });

    test("public trip: pass — browse anonymously (200)", async () => {
        const encoded = encodeId("trip123");
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());

        const res = await fetch(`${baseUrl}/trips/${encoded}/join`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({}),
        });
        expect(res.status).toBe(200);
        const body = await res.json();
        expect(body.anonymous).toBe(true);
    });

    test("join with consent records it on the claimed seat", async () => {
        const encoded = encodeId("trip123");
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());
        mockTripUserService.claimSeat.mockResolvedValueOnce({ _id: "member2", name: "Bob", token: "tok-bob" });
        mockTripUserService.setConsent.mockClear();

        const consent = { cgu: { version: "1", ...ACCEPTED } };
        const res = await fetch(`${baseUrl}/trips/${encoded}/join`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ tripUserId: "member2", consent }),
        });

        expect(res.status).toBe(200);
        // the consent rides in the claim update: a separate write could fail once
        // the token is minted, leaving the seat claimed but unreachable
        expect(mockTripUserService.claimSeat).toHaveBeenCalledWith("member2", { consent: normalizedConsent("cgu", ACCEPTED_AT) });
        expect(mockTripUserService.setConsent).not.toHaveBeenCalled();
    });

    test("join without consent writes nothing and does not error (older clients)", async () => {
        const encoded = encodeId("trip123");
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());
        mockTripUserService.claimSeat.mockResolvedValueOnce({ _id: "member2", name: "Bob", token: "tok-bob" });
        mockTripUserService.setConsent.mockClear();

        const res = await fetch(`${baseUrl}/trips/${encoded}/join`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ tripUserId: "member2" }),
        });

        expect(res.status).toBe(200);
        expect(mockTripUserService.claimSeat).toHaveBeenCalledWith("member2", { consent: null });
        expect(mockTripUserService.setConsent).not.toHaveBeenCalled();
    });

    test("an invalid consent is rejected before the seat is claimed (422)", async () => {
        const encoded = encodeId("trip123");
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());
        mockTripUserService.claimSeat.mockClear();
        mockTripUserService.setConsent.mockClear();

        const res = await fetch(`${baseUrl}/trips/${encoded}/join`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ tripUserId: "member2", consent: { cgu: { version: 1 } } }),
        });

        expect(res.status).toBe(422);
        // claimSeat already minted a token: throwing afterwards would leave a seat
        // claimed that nobody can ever reach, since the caller never gets the token
        expect(mockTripUserService.claimSeat).not.toHaveBeenCalled();
        expect(mockTripUserService.setConsent).not.toHaveBeenCalled();
    });

    test("an invalid consent is rejected before a seat switch releases the old seat (422)", async () => {
        const encoded = encodeId("trip123");
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce(memberUser);
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());
        mockTripUserService.switchSeat.mockClear();

        const res = await fetch(`${baseUrl}/trips/${encoded}/join`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-user-token": "tok-alice" },
            body: JSON.stringify({ tripUserId: "member2", consent: { restrictions: { version: 1 } } }),
        });

        expect(res.status).toBe(422);
        // a switch releases the previous seat: throwing after it would leave the
        // member without the seat they were sitting on
        expect(mockTripUserService.switchSeat).not.toHaveBeenCalled();
    });

    test("seat switch records the consent on the new seat, never on the one left", async () => {
        const encoded = encodeId("trip123");
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce(memberUser);
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());
        mockTripUserService.switchSeat.mockResolvedValueOnce({ _id: "member2", name: "Bob", token: "tok-bob" });
        mockTripUserService.setConsent.mockClear();

        const consent = { restrictions: { version: "1", ...ACCEPTED } };
        const res = await fetch(`${baseUrl}/trips/${encoded}/join`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-user-token": "tok-alice" },
            body: JSON.stringify({ tripUserId: "member2", consent }),
        });

        expect(res.status).toBe(200);
        // the switch carries the consent on the claim of the new seat, in the same
        // transaction: the seat left behind is freed and erased, never stamped
        expect(mockTripUserService.switchSeat).toHaveBeenCalledWith("member1", "member2", { consent: normalizedConsent("restrictions", ACCEPTED_AT) });
        expect(mockTripUserService.setConsent).not.toHaveBeenCalled();
    });

    test("member reclaiming own seat still gets its consent recorded (resume path)", async () => {
        const encoded = encodeId("trip123");
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce(memberUser);
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());
        mockTripUserService.setConsent.mockClear();

        const consent = { cgu: { version: "1", ...ACCEPTED } };
        const res = await fetch(`${baseUrl}/trips/${encoded}/join`, {
            method: "POST",
            headers: { "Content-Type": "application/json", "x-user-token": "tok-alice" },
            body: JSON.stringify({ tripUserId: "member1", consent }),
        });

        expect(res.status).toBe(200);
        expect(mockTripUserService.setConsent).toHaveBeenCalledWith("member1", normalizedConsent("cgu", ACCEPTED_AT));
    });
});


describe("POST /trips/:tripId/leave", () => {

    test("member leaves — releases seat (204)", async () => {
        const encoded = encodeId("trip123");
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce(memberUser);
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());
        mockTripUserService.releaseSeat.mockResolvedValueOnce({});

        const res = await fetch(`${baseUrl}/trips/${encoded}/leave`, {
            method: "POST",
            headers: { "x-user-token": "tok-alice" },
        });
        expect(res.status).toBe(204);
    });

    test("non-member gets 403", async () => {
        const encoded = encodeId("trip123");
        mockTripUserService.getTripUserByToken.mockResolvedValueOnce(strangerUser);
        mockTripService.getTrip.mockResolvedValueOnce(fakeTrip());

        const res = await fetch(`${baseUrl}/trips/${encoded}/leave`, {
            method: "POST",
            headers: { "x-user-token": "tok-stranger" },
        });
        expect(res.status).toBe(403);
    });

    test("anonymous gets 401", async () => {
        const encoded = encodeId("trip123");
        const res = await fetch(`${baseUrl}/trips/${encoded}/leave`, {
            method: "POST",
        });
        expect(res.status).toBe(401);
    });
});
