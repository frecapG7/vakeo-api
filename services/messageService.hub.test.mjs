import { jest } from "@jest/globals";
import Message from "../models/messageModel.mjs";
import { getHubConversations } from "./messageService.mjs";

/**
 * Les projections du hub ne sont pas observables sur une réponse mockée : ce
 * qu'on teste, c'est le pipeline envoyé à Mongo. Un `$lookup` par
 * `localField`/`foreignField` ramène le document joint entier, et `select: false`
 * ne s'applique pas dans une agrégation — c'est exactement par là que le token
 * de siège fuyait dans `lastMessageUser` (issue #90).
 */
const capturePipeline = async () => {
    const spy = jest.spyOn(Message, "aggregate").mockResolvedValueOnce([]);
    try {
        await getHubConversations("65f1c0a1b2c3d4e5f6071810", null);
        return spy.mock.calls[0][0];
    } finally {
        spy.mockRestore();
    }
};

const lookupFor = (pipeline, from) => {
    const stage = pipeline.find((candidate) => candidate.$lookup?.from === from);
    expect(stage).toBeDefined();
    return stage.$lookup;
};

const finalProject = (pipeline) => {
    // Les $project des lookups sont imbriqués dans $lookup.pipeline : le seul
    // $project de premier niveau est la projection de sortie.
    const stage = pipeline.find((candidate) => candidate.$project);
    expect(stage).toBeDefined();
    return stage.$project;
};

describe("messageService.getHubConversations — projections des lookups", () => {
    test("le lookup tripusers passe par un pipeline projeté, pas par localField/foreignField", async () => {
        const lookup = lookupFor(await capturePipeline(), "tripusers");

        expect(lookup.localField).toBeUndefined();
        expect(lookup.foreignField).toBeUndefined();
        expect(Array.isArray(lookup.pipeline)).toBe(true);

        const project = lookup.pipeline.find((stage) => stage.$project).$project;
        expect(project).toEqual({ _id: 1, name: 1, avatar: 1 });
    });

    test("le lookup events est projeté de la même façon", async () => {
        const lookup = lookupFor(await capturePipeline(), "events");

        expect(lookup.localField).toBeUndefined();
        expect(lookup.foreignField).toBeUndefined();

        const project = lookup.pipeline.find((stage) => stage.$project).$project;
        expect(project).toEqual({ _id: 1, name: 1 });
    });

    test("les deux lookups matchent par $expr, sans étape $count parasite", async () => {
        const pipeline = await capturePipeline();

        for (const from of ["tripusers", "events"]) {
            const lookup = lookupFor(pipeline, from);
            const match = lookup.pipeline.find((stage) => stage.$match).$match;
            expect(match.$expr.$eq).toHaveLength(2);
            expect(lookup.pipeline.some((stage) => stage.$count)).toBe(false);
        }
    });

    test("la projection de sortie reconstruit lastMessageUser champ par champ", async () => {
        const project = finalProject(await capturePipeline());

        // Pas `"$userData"` : le trio explicite interdit de ré-émettre le
        // document brut même si le lookup régresse.
        expect(project.lastMessageUser).toEqual({
            _id: "$userData._id",
            name: "$userData.name",
            avatar: "$userData.avatar"
        });
    });

    test("les $unwind qui scalarisent eventData et userData sont épinglés dans le pipeline", async () => {
        const pipeline = await capturePipeline();

        // La shape scalaire de `lastMessageUser` et le `$ifNull` de `title` ne
        // tiennent que si ces aplatissements s'exécutent entre les lookups et
        // le $project final. Les asserter ici : sans cela, la suite resterait
        // verte si l'un d'eux était supprimé (review PR #91).
        const projectIndex = pipeline.findIndex((stage) => stage.$project);
        const lastLookupIndex = pipeline.reduce(
            (acc, stage, index) => (stage.$lookup ? index : acc),
            -1
        );

        for (const path of ["$eventData", "$userData"]) {
            const unwindIndex = pipeline.findIndex((stage) => stage.$unwind?.path === path);
            expect(unwindIndex).toBeGreaterThan(lastLookupIndex);
            expect(unwindIndex).toBeLessThan(projectIndex);
            expect(pipeline[unwindIndex].$unwind.preserveNullAndEmptyArrays).toBe(true);
        }
    });

    test("aucune étape du pipeline ne référence le token de siège", async () => {
        const pipeline = await capturePipeline();
        const serialized = JSON.stringify(pipeline);

        expect(serialized).not.toContain("token");
        expect(serialized).not.toContain("consent");
        expect(serialized).not.toContain("restrictions");
    });

    // Passthrough uniquement : le résultat mocké est écrit à la main, ce test
    // vérifie que le service ne retouche pas ce que Mongo renvoie. La shape
    // elle-même est épinglée par les tests sur le pipeline capturé.
    test("getHubConversations ne transforme pas le résultat de l'aggregate", async () => {
        const spy = jest.spyOn(Message, "aggregate").mockResolvedValueOnce([
            {
                conversationId: "65f1c0a1b2c3d4e5f6071811",
                title: "Road trip Albanie",
                lastMessage: "on part à 8h",
                lastMessageDate: new Date("2026-01-01T10:00:00.000Z"),
                lastMessageUser: { _id: "65f1c0a1b2c3d4e5f6071820", name: "Alex", avatar: null },
                unreadCount: 2
            }
        ]);

        try {
            const [conversation] = await getHubConversations(
                "65f1c0a1b2c3d4e5f6071810",
                "65f1c0a1b2c3d4e5f6071820"
            );

            expect(Object.keys(conversation).sort()).toEqual([
                "conversationId",
                "lastMessage",
                "lastMessageDate",
                "lastMessageUser",
                "title",
                "unreadCount"
            ]);
            expect(Object.keys(conversation.lastMessageUser).sort()).toEqual(["_id", "avatar", "name"]);
        } finally {
            spy.mockRestore();
        }
    });
});
