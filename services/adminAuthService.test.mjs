import { jest } from "@jest/globals";
import { InvalidError, NotFoundError } from "../utils/errors.mjs";

/**
 * Cycle de vie des comptes admin (CLI) — service réel, modèles mockés.
 *
 * provisionAdmin / setStatus / resetPassword / listAdmins n'ont AUCUNE route
 * HTTP : ce fichier est le seul endroit où elles sont couvertes. Les modèles
 * sont mockés (aucune base Mongo), le service et utils/adminPassword sont
 * réels — le format scrypt et la politique de mot de passe sont exercés pour
 * de vrai, comme dans routes/admin/auth.test.mjs.
 */

const mockAdminUser = {
    findOne: jest.fn(),
    findById: jest.fn(),
    exists: jest.fn(),
    create: jest.fn(),
    updateOne: jest.fn(),
    findOneAndUpdate: jest.fn(),
    find: jest.fn()
};

const mockAdminSession = {
    create: jest.fn(),
    findOne: jest.fn(),
    deleteOne: jest.fn(),
    deleteMany: jest.fn(),
    updateOne: jest.fn()
};

jest.unstable_mockModule("../models/adminUserModel.mjs", () => ({
    default: mockAdminUser,
    ADMIN_USER_STATUSES: ["active", "disabled"]
}));
jest.unstable_mockModule("../models/adminSessionModel.mjs", () => ({ default: mockAdminSession }));

const PASSWORD = "correct horse battery staple";
const NEW_PASSWORD = "another correct horse staple";

let provisionAdmin, setStatus, resetPassword, listAdmins;

beforeAll(async () => {
    ({ provisionAdmin, setStatus, resetPassword, listAdmins } = await import("./adminAuthService.mjs"));
});

beforeEach(() => {
    jest.clearAllMocks();
});

describe("provisionAdmin (CLI create)", () => {
    test("normalise l'email, crée un compte actif et ne fuit pas le hash", async () => {
        mockAdminUser.exists.mockResolvedValue(null);
        mockAdminUser.create.mockImplementation(async (doc) => ({ _id: "admin-id-1", ...doc }));

        const admin = await provisionAdmin({ email: "  OPS@Vakeo.FR ", displayName: "  Ops  ", password: PASSWORD });

        expect(mockAdminUser.exists).toHaveBeenCalledWith({ email: "ops@vakeo.fr" });
        const created = mockAdminUser.create.mock.calls[0][0];
        expect(created.email).toBe("ops@vakeo.fr");
        expect(created.displayName).toBe("Ops");
        expect(created.status).toBe("active");
        expect(created.passwordHash).toMatch(/^scrypt\$/);
        expect(created.passwordChangedAt).toBeInstanceOf(Date);
        expect(admin).toEqual({ id: "admin-id-1", email: "ops@vakeo.fr", displayName: "Ops" });
        expect("passwordHash" in admin).toBe(false);
    });

    test("email malformé = 422 avant toute lecture en base", async () => {
        const err = await provisionAdmin({ email: "notanemail", password: PASSWORD }).catch((e) => e);
        expect(err).toBeInstanceOf(InvalidError);
        expect(err.statusCode).toBe(422);
        expect(mockAdminUser.exists).not.toHaveBeenCalled();
        expect(mockAdminUser.create).not.toHaveBeenCalled();
    });

    test("mot de passe trop court = 422 avant toute écriture", async () => {
        await expect(provisionAdmin({ email: "ops@vakeo.fr", password: "short" })).rejects.toBeInstanceOf(InvalidError);
        expect(mockAdminUser.exists).not.toHaveBeenCalled();
        expect(mockAdminUser.create).not.toHaveBeenCalled();
    });

    test("email déjà pris = 422, sans tenter la création", async () => {
        mockAdminUser.exists.mockResolvedValue({ _id: "admin-id-1" });
        await expect(provisionAdmin({ email: "ops@vakeo.fr", password: PASSWORD })).rejects.toMatchObject({ statusCode: 422 });
        expect(mockAdminUser.create).not.toHaveBeenCalled();
    });

    test("course à l'index unique (erreur 11000) traduite en 422", async () => {
        mockAdminUser.exists.mockResolvedValue(null);
        mockAdminUser.create.mockRejectedValue(Object.assign(new Error("duplicate key"), { code: 11000 }));
        await expect(provisionAdmin({ email: "ops@vakeo.fr", password: PASSWORD })).rejects.toMatchObject({
            statusCode: 422,
            message: "An admin account already exists with this email"
        });
    });

    test("une erreur inattendue de create est propagée telle quelle", async () => {
        mockAdminUser.exists.mockResolvedValue(null);
        mockAdminUser.create.mockRejectedValue(new Error("mongo down"));
        const err = await provisionAdmin({ email: "ops@vakeo.fr", password: PASSWORD }).catch((e) => e);
        expect(err).toBeInstanceOf(Error);
        expect(err).not.toBeInstanceOf(InvalidError);
        expect(err.message).toBe("mongo down");
    });
});

describe("setStatus (CLI disable/enable)", () => {
    test("statut inconnu = 422 sans toucher la base", async () => {
        await expect(setStatus("ops@vakeo.fr", "banned")).rejects.toMatchObject({ statusCode: 422 });
        expect(mockAdminUser.findOneAndUpdate).not.toHaveBeenCalled();
        expect(mockAdminSession.deleteMany).not.toHaveBeenCalled();
    });

    test("compte inconnu = 404, aucune session révoquée", async () => {
        mockAdminUser.findOneAndUpdate.mockResolvedValue(null);
        await expect(setStatus("ghost@vakeo.fr", "disabled")).rejects.toBeInstanceOf(NotFoundError);
        expect(mockAdminSession.deleteMany).not.toHaveBeenCalled();
    });

    test("bascule le statut, révoque toutes les sessions et normalise l'email", async () => {
        mockAdminUser.findOneAndUpdate.mockResolvedValue({
            _id: "admin-id-1", email: "ops@vakeo.fr", displayName: "Ops", status: "disabled"
        });

        const admin = await setStatus("  OPS@vakeo.fr ", "disabled");

        expect(mockAdminUser.findOneAndUpdate).toHaveBeenCalledWith(
            { email: "ops@vakeo.fr" },
            { $set: { status: "disabled" } },
            { new: true }
        );
        expect(mockAdminSession.deleteMany).toHaveBeenCalledWith({ admin: "admin-id-1" });
        expect(admin).toEqual({ id: "admin-id-1", email: "ops@vakeo.fr", displayName: "Ops" });
    });

    test("la réactivation révoque aussi les sessions (un token ne revit pas)", async () => {
        mockAdminUser.findOneAndUpdate.mockResolvedValue({
            _id: "admin-id-1", email: "ops@vakeo.fr", displayName: "Ops", status: "active"
        });

        await setStatus("ops@vakeo.fr", "active");

        expect(mockAdminSession.deleteMany).toHaveBeenCalledWith({ admin: "admin-id-1" });
    });
});

describe("resetPassword (CLI reset-password)", () => {
    test("mot de passe faible = 422 avant toute lecture en base", async () => {
        await expect(resetPassword("ops@vakeo.fr", "short")).rejects.toMatchObject({ statusCode: 422 });
        expect(mockAdminUser.findOne).not.toHaveBeenCalled();
    });

    test("compte inconnu = 404, aucune écriture ni révocation", async () => {
        mockAdminUser.findOne.mockResolvedValue(null);
        await expect(resetPassword("ghost@vakeo.fr", NEW_PASSWORD)).rejects.toBeInstanceOf(NotFoundError);
        expect(mockAdminUser.updateOne).not.toHaveBeenCalled();
        expect(mockAdminSession.deleteMany).not.toHaveBeenCalled();
    });

    test("écriture ciblée (updateOne, pas save) puis révocation des sessions", async () => {
        mockAdminUser.findOne.mockResolvedValue({ _id: "admin-id-1", email: "ops@vakeo.fr" });

        await resetPassword(" OPS@vakeo.fr ", NEW_PASSWORD);

        expect(mockAdminUser.findOne).toHaveBeenCalledWith({ email: "ops@vakeo.fr" });
        expect(mockAdminUser.updateOne).toHaveBeenCalledTimes(1);
        const [filter, update] = mockAdminUser.updateOne.mock.calls[0];
        expect(filter).toEqual({ _id: "admin-id-1" });
        expect(update.$set.passwordHash).toMatch(/^scrypt\$/);
        expect(update.$set.passwordChangedAt).toBeInstanceOf(Date);
        expect(mockAdminSession.deleteMany).toHaveBeenCalledWith({ admin: "admin-id-1" });
    });
});

describe("listAdmins (CLI list)", () => {
    test("projection inventaire triée par email, sans fuite du hash", async () => {
        const lastLogin = new Date("2027-01-01T10:00:00Z");
        const sort = jest.fn().mockResolvedValue([
            { _id: "id-b", email: "b@vakeo.fr", displayName: "B", status: "active", lastLoginAt: lastLogin, passwordHash: "scrypt$secret" },
            { _id: "id-a", email: "a@vakeo.fr", status: "disabled", passwordHash: "scrypt$secret" }
        ]);
        mockAdminUser.find.mockReturnValue({ sort });

        const admins = await listAdmins();

        expect(mockAdminUser.find).toHaveBeenCalledWith({});
        expect(sort).toHaveBeenCalledWith({ email: 1 });
        expect(admins).toEqual([
            { id: "id-b", email: "b@vakeo.fr", displayName: "B", status: "active", lastLoginAt: lastLogin },
            { id: "id-a", email: "a@vakeo.fr", status: "disabled", lastLoginAt: null }
        ]);
        expect(admins.every((admin) => !("passwordHash" in admin))).toBe(true);
    });

    test("aucun compte = tableau vide", async () => {
        mockAdminUser.find.mockReturnValue({ sort: jest.fn().mockResolvedValue([]) });
        await expect(listAdmins()).resolves.toEqual([]);
    });
});
