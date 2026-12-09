import { jest } from "@jest/globals";
import mongoose from "mongoose";
import TripUser from "../models/tripUserModel.mjs";
import Trip from "../models/tripModel.mjs";
import { applyConsent, storedConsent } from "../utils/consents.mjs";
import { InvalidError } from "../utils/errors.mjs";
import { addSeatsToTrip, buildTripUser, claimSeat, releaseSeat, rotateTripUserToken, switchSeat } from "./tripUserService.mjs";


describe("TripUser token — model & service (seat model)", () => {

    test("schema has token field with select:false and partial unique index", () => {
        const tokenPath = TripUser.schema.path("token");
        expect(tokenPath).toBeDefined();
        expect(tokenPath.options.select).toBe(false);
        expect(tokenPath.options.index.unique).toBe(true);
        expect(tokenPath.options.index.partialFilterExpression).toEqual({ token: { $type: "string" } });
    });

    test("schema has no default for token (seats start free)", () => {
        const tokenPath = TripUser.schema.path("token");
        expect(tokenPath.options.default).toBeUndefined();
    });

    test("buildTripUser creates a seat with NO token (free seat)", () => {
        const user = buildTripUser({ name: "Alice", avatar: "img" });
        expect(user.name).toBe("Alice");
        expect(user.avatar).toBe("img");
        expect(user.token).toBeUndefined();
    });

    test("explicit token on construction is preserved", () => {
        const user = new TripUser({ name: "Carol", token: "explicit-token-value" });
        expect(user.token).toBe("explicit-token-value");
    });

    test("buildTripUser preserves name and avatar", () => {
        const user = buildTripUser({ name: "Bob", avatar: "pic" });
        expect(user.name).toBe("Bob");
        expect(user.avatar).toBe("pic");
    });
});


/**
 * The following functions require a live MongoDB connection and are
 * verified via syntax check + manual/integration testing, not unit tests:
 *   - getTripUserByToken(token)  → findOne({ token }).select("+token")
 *   - rotateTripUserToken(id)    → findByIdAndUpdate with new random token
 *   - claimSeat(tripUserId)     → atomic findOneAndUpdate({ token: null })
 *   - releaseSeat(tripUserId)    → $unset token (seat goes back to free)
 *   - setConsent(id, consent)    → read-modify-write of the consent record
 */

describe("TripUser consent — RGPD records on the seat", () => {
    // Relative dates: the helper clamps future dates, so a fixed one would fail on a
    // clock that precedes it.
    const ACCEPTED_AT = new Date(Date.now() - 24 * 3600 * 1000);
    const ACCEPTED = { version: "1", acceptedAt: ACCEPTED_AT.toISOString() };

    test("buildTripUser records the consent it is given", () => {
        const user = buildTripUser({ name: "Alice", consent: { cgu: ACCEPTED, restrictions: ACCEPTED } });

        expect(user.consent.cgu.version).toBe("1");
        expect(user.consent.cgu.acceptedAt).toEqual(ACCEPTED_AT);
        expect(user.consent.restrictions.version).toBe("1");
    });

    test("buildTripUser without consent leaves no consent record (older clients)", () => {
        const user = buildTripUser({ name: "Alice" });

        expect(user.consent).toBeUndefined();
        expect(user.toJSON().consent).toBeUndefined();
    });

    test("serialization serves the consent as stored, without subdocument noise", () => {
        const user = buildTripUser({ name: "Alice", consent: { cgu: ACCEPTED } });
        const json = user.toJSON();

        expect(json.consent.restrictions).toBeUndefined();
        expect(Object.keys(json.consent.cgu).sort()).toEqual(["acceptedAt", "revokedAt", "version"]);
        expect(typeof json.consent.cgu.version).toBe("string");
    });

    test("a populated seat inside a trip serves its consent (GET /trips/:id path)", () => {
        const seat = new TripUser({
            _id: new mongoose.Types.ObjectId(),
            name: "Alice",
            consent: { cgu: { version: "1", acceptedAt: ACCEPTED_AT } },
        });
        const trip = new Trip({ name: "Summer", users: [seat._id] });
        // mimics what populate() does, without touching a DB
        trip._doc.users = [seat];
        trip.populated("users", [seat]);

        const payload = trip.toObject();

        expect(payload.users[0].consent.cgu.version).toBe("1");
    });

    test("strict mode drops a scope the schema does not know", () => {
        const user = new TripUser({
            name: "Alice",
            consent: { cgv: { version: "1", acceptedAt: ACCEPTED_AT } },
        });

        expect(user.consent.cgv).toBeUndefined();
    });

    test("assigning a plain consent on a loaded seat casts into the subdocument (PUT path)", () => {
        const seat = new TripUser({ name: "Alice" });
        // what PUT /trips/:tripId/users/:tripUserId does before its single save
        seat.consent = applyConsent(seat.consent, { restrictions: ACCEPTED });

        expect(seat.consent.restrictions.version).toBe("1");
        expect(seat.toJSON().consent.restrictions.version).toBe("1");
    });

    test("a stored consent is read back plainly and stays revocable", () => {
        const seat = new TripUser({
            name: "Alice",
            consent: { restrictions: { version: "1", acceptedAt: ACCEPTED_AT } },
        });

        // relative date: the helper clamps anything in the future
        const revokedAt = new Date(Date.now() - 60 * 1000);

        const withdrawn = applyConsent(seat.consent, {
            restrictions: { version: "1", revokedAt: revokedAt.toISOString() },
        });

        expect(withdrawn.restrictions.revokedAt).toEqual(revokedAt);
        expect(withdrawn.restrictions.acceptedAt).toEqual(ACCEPTED_AT);
        // the helper works on a copy: the loaded seat is only changed by the caller's save
        expect(seat.consent.restrictions.revokedAt).toBeNull();
    });

    test("a withdrawal-only payload records nothing (no empty consent object)", () => {
        const user = buildTripUser({
            name: "Alice",
            consent: { restrictions: { version: "1", revokedAt: new Date(Date.now() - 60_000).toISOString() } },
        });

        expect(user.consent).toBeUndefined();
    });
});

describe("addSeatsToTrip — validation before any write", () => {

    test("rejects a consent on a seat entry: a member cannot give it for someone else", async () => {
        await expect(addSeatsToTrip("trip123", [{ name: "Bob", consent: { cgu: { version: "1" } } }]))
            .rejects.toThrow(InvalidError);
    });

    test("still rejects an entry with an _id, and a missing name", async () => {
        await expect(addSeatsToTrip("trip123", [{ _id: "seat1", name: "Bob" }])).rejects.toThrow(InvalidError);
        await expect(addSeatsToTrip("trip123", [{}])).rejects.toThrow(InvalidError);
    });
});

describe("claimSeat — the consent lands in the same update as the token", () => {

    // Relative dates: the helper clamps future dates, so a fixed one would fail on a
    // clock that precedes it.
    const ACCEPTED_AT = new Date(Date.now() - 24 * 3600 * 1000);
    const ACCEPTED = { version: "1", acceptedAt: ACCEPTED_AT.toISOString() };

    afterEach(() => {
        jest.restoreAllMocks();
    });

    // findOneAndUpdate returns a query: the service awaits `.select("+token")`
    const mockClaimQuery = (resolved = null) => {
        const select = jest.fn(async () => resolved);
        const spy = jest.spyOn(TripUser, "findOneAndUpdate").mockReturnValueOnce({ select });
        return spy;
    };

    test("writes the consent with the token, in one conditional update", async () => {
        const spy = mockClaimQuery({ _id: "member2", token: "tok-bob" });

        await claimSeat("member2", { consent: { restrictions: ACCEPTED } });

        const [filter, update, options] = spy.mock.calls[0];
        // conditional on a free seat, so the consent can only land on the claimer
        expect(filter).toEqual({ _id: "member2", token: null });
        expect(typeof update.token).toBe("string");
        expect(update.consent.restrictions.version).toBe("1");
        expect(update.consent.restrictions.acceptedAt).toEqual(ACCEPTED_AT);
        expect(options).toEqual({ returnDocument: "after" });
    });

    test("without consent the update carries the token only (older clients)", async () => {
        const spy = mockClaimQuery();

        await claimSeat("member2");

        expect(Object.keys(spy.mock.calls[0][1])).toEqual(["token"]);
    });

    test("a withdrawal-only payload writes no consent field", async () => {
        const spy = mockClaimQuery();

        await claimSeat("member2", {
            consent: { restrictions: { version: "1", revokedAt: new Date(Date.now() - 60_000).toISOString() } },
        });

        expect(spy.mock.calls[0][1].consent).toBeUndefined();
    });

    test("the session passes through and never leaks into the update", async () => {
        const spy = mockClaimQuery();
        const session = { id: "fake-session" };

        await claimSeat("member2", { session, consent: { cgu: ACCEPTED } });

        expect(spy.mock.calls[0][2]).toEqual({ returnDocument: "after", session });
    });

    test("switchSeat records the consent on the seat it claims, inside the transaction", async () => {
        const session = {
            withTransaction: jest.fn(async (fn) => fn()),
            endSession: jest.fn(async () => {}),
        };
        jest.spyOn(mongoose, "startSession").mockResolvedValueOnce(session);
        const claimSpy = mockClaimQuery({ _id: "member2", token: "tok-bob" });
        const releaseSpy = jest.spyOn(TripUser, "findByIdAndUpdate").mockResolvedValueOnce(null);

        await switchSeat("member1", "member2", { consent: { cgu: ACCEPTED } });

        expect(claimSpy.mock.calls[0][1].consent.cgu.version).toBe("1");
        expect(claimSpy.mock.calls[0][2].session).toBe(session);
        // the seat left behind is released, and carries nothing forward
        expect(releaseSpy.mock.calls[0][0]).toBe("member1");
        expect(releaseSpy.mock.calls[0][2].session).toBe(session);
    });
});

describe("releaseSeat — the freed seat carries nothing from its previous holder", () => {

    afterEach(() => {
        jest.restoreAllMocks();
    });

    test("clears the token, the art. 9 data and their consent in the same update", async () => {
        const spy = jest.spyOn(TripUser, "findByIdAndUpdate").mockResolvedValueOnce(null);

        await releaseSeat("member1");

        // switchSeat releases the seat being left through this same call
        expect(spy).toHaveBeenCalledWith(
            "member1",
            { $unset: { token: "", restrictions: "", consent: "" } },
            { returnDocument: "after" }
        );
    });

    test("keeps the seat identity and its options untouched (session passes through)", async () => {
        const spy = jest.spyOn(TripUser, "findByIdAndUpdate").mockResolvedValueOnce(null);
        const session = { id: "fake-session" };

        await releaseSeat("member1", { session });

        expect(spy.mock.calls[0][2]).toEqual({ returnDocument: "after", session });
        // name/avatar are the slot, not the holder: they are never unset
        expect(spy.mock.calls[0][1].$unset.name).toBeUndefined();
        expect(spy.mock.calls[0][1].$unset.avatar).toBeUndefined();
    });
});

describe("stored consent � what mongoose writes when a consent is cleared", () => {
    // Relative date: the helper clamps anything in the future
    const ACCEPTED_AT = new Date(Date.now() - 24 * 3600 * 1000);

    const seeded = () => TripUser.hydrate({
        _id: new mongoose.Types.ObjectId(),
        name: "Alice",
        token: "tok",
        restrictions: [],
        consent: { cgu: { version: "1", acceptedAt: ACCEPTED_AT, revokedAt: null } },
    });

    test("an emptied consent is $unset, never persisted as an empty object", () => {
        const seat = seeded();
        // if a consent ever has to be cleared, the save must unset the field rather
        // than write `{}`: absence has to keep meaning "never asked"
        seat.consent = storedConsent({});
        seat.name = "Alicia";

        const delta = seat.$__delta()[1];
        expect(delta.$unset).toEqual({ consent: 1 });
        expect(delta.$set?.consent).toBeUndefined();
    });

    test("what the PUT computes for a withdrawal of a scope never accepted", () => {
        const seat = seeded();
        // nothing to record, and nothing to erase either: the cgu record is served
        // back untouched, so the save writes no consent at all
        seat.consent = storedConsent(applyConsent(seat.consent, {
            restrictions: { version: "1", revokedAt: new Date(Date.now() - 60_000).toISOString() },
        }));

        expect(seat.consent.cgu.version).toBe("1");
        expect(seat.$__delta()).toBeUndefined();
    });

    test("the guard is what keeps `{}` out: assigning it would be persisted", () => {
        const seat = TripUser.hydrate({
            _id: new mongoose.Types.ObjectId(), name: "Alice", token: "tok", restrictions: [],
        });
        seat.consent = {};

        expect(seat.$__delta()[1].$set.consent).toEqual({});
    });

    test("a consent that is already absent is left untouched (no $unset, no $set)", () => {
        const seat = TripUser.hydrate({
            _id: new mongoose.Types.ObjectId(), name: "Alice", token: "tok", restrictions: [],
        });
        seat.consent = undefined;

        // no consent, nothing assigned: the save writes no consent operation at all
        expect(seat.$__delta()).toBeUndefined();
    });
});

describe("rotateTripUserToken � mint a fresh token", () => {

    afterEach(() => {
        jest.restoreAllMocks();
    });

    test("returns the new token and hands only mongoose options to the driver", async () => {
        const select = jest.fn(async () => ({ token: "fresh-token" }));
        const spy = jest.spyOn(TripUser, "findByIdAndUpdate").mockReturnValueOnce({ select });

        const token = await rotateTripUserToken("member1");

        expect(token).toBe("fresh-token");
        const [id, update, options] = spy.mock.calls[0];
        expect(id).toBe("member1");
        expect(typeof update.token).toBe("string");
        expect(update.token).not.toBe("fresh-token");
        // regression: an undefined `options` spread here threw a ReferenceError (500)
        expect(options).toEqual({ returnDocument: "after" });
        expect(select).toHaveBeenCalledWith("+token");
    });

    test("returns null when the seat is gone", async () => {
        const select = jest.fn(async () => null);
        jest.spyOn(TripUser, "findByIdAndUpdate").mockReturnValueOnce({ select });

        expect(await rotateTripUserToken("member1")).toBeNull();
    });
});

describe("switchSeat � the transaction belongs to the service", () => {

    afterEach(() => {
        jest.restoreAllMocks();
    });

    test("refuses any option other than consent instead of ignoring it silently", async () => {
        const start = jest.spyOn(mongoose, "startSession");
        const claim = jest.spyOn(TripUser, "findOneAndUpdate");

        await expect(switchSeat("member1", "member2", { session: { id: "caller" } }))
            .rejects.toThrow(TypeError);
        // no half-done move, no session opened
        expect(start).not.toHaveBeenCalled();
        expect(claim).not.toHaveBeenCalled();
    });
});
