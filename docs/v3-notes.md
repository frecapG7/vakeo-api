# v3 — Conventions, décisions et pièges

Notes de contexte pour travailler sur l'API v3. Fichier maintenu à la main — le mettre à jour quand une décision évolue.

## Modèle d'identité v3

- **Pas de compte utilisateur.** L'identité est un siège (`TripUser`), propriété d'un seul trip.
- Le client s'authentifie avec le token du siège (header `x-user-token`, stratégie passport `user-token`).
- Un siège ne référence pas son trip (`Trip.users` porte les refs) — impossible de faire "mes trips" côté serveur. Conséquence : le front mémorise les couples (encodedId, token), d'où `POST /trips/batch`.
- Les ids de trip dans les URLs v3 sont chiffrés (AES-256-GCM, `idEncoderService`) — jamais d'ObjectId brut. `resolveEncodedTripId` jette `InvalidError` (422) sur id altéré.

## Pagination (curseurs)

- Contrat commun aux listes v3 (events, polls, messages) : curseur opaque base64 via `buildCursor`/`readCursor` (`utils/pagination.mjs`), envoyé tel quel en query `cursor`, arrêt quand `nextCursor` vaut `null`. Plus de `prevCursor`.
- Le curseur embarque le champ de tri + `_id` en tie-breaker : events `{ _id, startDate }` (tri asc), messages `{ _id, createdAt }` (tri desc, `createdAt`/`_id` en `-1`), polls `{ _id }`.
- Un curseur malformé → `InvalidError` (fail-closed).
- **Breaking pour le front** : ancien format `_id` brut refusé depuis la migration.

## POST /trips/batch (hydratation multi-identités)

- Body : `{ trips: [{ id, token? }] }`, 1 à 30 entrées, ids uniques (doublon → 422 global).
- Réponse : `{ trips: [...] }` — uniquement les trips lisibles, **dans l'ordre du batch**.
- Toute la logique est dans `tripService.batchHydrate` ; la route (`routes/v3/trips.mjs`) est un délégué de 3 lignes.
- Deux requêtes DB : `getTripUsersByTokens` (tokens → sièges), puis un `Trip.find` avec la visibilité **dans la query** :
  `$or: [{ isPrivate: { $ne: true } }, { users: { $in: seatIds } }]`.
  Un seul `$lookup`-free one-shot est impossible tant que `TripUser` n'a pas de champ `trip`.
- Le critère est "n'importe lequel de mes sièges débloque un trip privé du batch" (détention du token = preuve), pas le couple (id, token) exact.
- Omission silencisée des trips invisibles — distinguer "introuvable" d'interdit fuiterait l'existence des privés.
- **Règle de visibilité dupliquée** : elle vit dans la query ET dans `canReadTrip` (`validationService`). Garder synchrones (`requireReadAccess` utilise `canReadTrip`).

## Join = bascule de siège atomique (POST /trips/:tripId/join)

- Le join accepte un header `x-user-token` **optionnel** (`optionalAuth`) : un appelant déjà assis dans le trip qui désigne un autre siège bascule en un seul appel — le couple leave+join côté front disparaît (et son risque d'incohérence avec lui).
- `switchSeat(previousTripUserId, tripUserId)` (tripUserService) : claim **conditionnel** du nouveau siège PUIS release de l'ancien, dans `withTransaction` — siège cible pris → retour null, l'ancien siège reste tokenisé. `claimSeat`/`releaseSeat` acceptent désormais un `options` mongoose (session) ; signature retro-compatible.
- Membre authentifié : le joinToken n'est plus requis sur un trip privé (l'appartenance est prouvée par le token de siège). Reclamer son propre siège = no-op (identité + token courants renvoyés) ; un membre sans siège cible reçoit son identité au lieu de `{ anonymous: true }`.
- Un token d'un autre trip est ignoré (premier join normal, `claimSeat`).

## Transactions MongoDB

- **Toujours `session.withTransaction`** (jamais le manuel `startTransaction/commitTransaction`) : retry auto des erreurs transitoires.
- Prérequis : replica set / sharded / managé. Prod et local = cluster OVH Public Cloud (replica set 3+ nœuds, `mongodb+srv`). Pas de standalone nulle part, pas de CI.
- Pattern `addSeatsToTrip` (enfants embarqués dans Trip) : update conditionnel `$expr` pour la limite, dans la transaction.
- Pattern `createTripStop` (enfants hors Trip) : write de synchronisation sur le doc trip au début de la transaction (`$set updatedAt`) → write conflict entre créations concurrentes → retry `withTransaction` avec snapshot frais → recomptage de la limite. TOCTOU sinon.

## Config / démarrage

- `TOKEN_SECRET` : requis, ≥ 32 caractères, validé au chargement de `config.mjs` (fail-fast). Utilisé aussi comme fallback d'`obfuscation_key` (idEncoderService).
- Les tests Jest chargent `.env` (dotenv) — `TOKEN_SECRET` y est défini (44 chars).

## Tests

- `node --experimental-vm-modules node_modules/jest/bin/jest.js`. Tout mocké via `jest.unstable_mockModule` — aucune vraie base en test.
- Répartition : routes = délégation + statuts HTTP ; services (`*.test.mjs`) = logique, avec mocks de modèles.
- Attention au piège des mocks : retourner des documents "complets" masque les bugs de projection (la fuite `isPrivate` est passée à travers parce que les mocks contenaient le champ).

## Pièges repo

- **Fichiers en CRLF** (tout le repo, re-vérifié oct. 2026 — la note « routes/v3 et tripUserService en LF » était périmée) : les éditions multi-lignes par remplacement de texte échouent sur ces fichiers — ancrer sur des lignes uniques.
- **v1 supprimée (2026-11-04)** : `routes/*.mjs` (routes, tokens et share legacy), `services/votesService.mjs`, `models/voteModel.mjs`, `services/tokenService.mjs` (JWT legacy), la stratégie passport `user-header` et `tripService.search` retirés avec elle. Seule surface HTTP : `/api/v3`.
- `Trip.find` avec projection explicite : toujours vérifier que les champs testés en aval (`isPrivate` !) y figurent.

## Contexte trip dans les routes v3 (`loadTripContext`)

- Pattern standard pour toute route v3 scopée sur un trip : `const { rawId, trip } = await loadTripContext(req, requireReadAccess)` en première ligne du handler (`services/tripContextService.mjs`). Résout l'id chiffré, charge le trip, applique le garde (`requireReadAccess` ou `requireMembership` de `validationService`), retourne `{ rawId, trip }`. Erreurs : `InvalidError` (id altéré, 422), trip introuvable (404), `ForbiddenError` (403).
- Garde passé explicitement en paramètre (choix délibéré vs middleware `req.tripContext`) : une route de lecture sans garde saute aux yeux au review au lieu d'être silencieusement publique.
- Migrations opportunistes restantes (prélude manuel `resolveEncodedTripId` + `getTrip` + garde, à remplacer au passage quand on touche le fichier) : `routes/v3/goods.mjs`, `links.mjs`, `polls.mjs`, `trips.mjs`, `tripStops.mjs`, `tripUsers.mjs`. Référence : `routes/v3/messages.mjs` (10 routes migrées) et `routes/v3/events.mjs` (migré, VAKAPI-136).
- Même idée pour la pagination des listes : `buildNextCursor(items, limit, fields)` (`utils/pagination.mjs`) remplace le bloc `items.length === limit ? buildCursor({...}) : null` — candidats restants : `polls.mjs` (`['_id']`), `goods.mjs` (attention : `._id.toString()` appliqué avant sérialisation).

## Compteurs par événement (messages, goods)

- `GET /trips/:tripId/events` et `GET /trips/:tripId/events/:eventId` exposent `messageCount`, `lastMessageAt` et `goodsCount: { total, missing }` (`missing` = goods `checked: false`), **toujours présents, à 0 plutôt qu'absents** : le front n'a pas de cas `undefined`.
- Calculés à la lecture, volontairement **pas** dénormalisés sur `Event` : un compteur persisté imposerait un dual-write (`createMessage` n'est pas transactionnel) ou `withTransaction` sur chaque envoi de message, et `missing` ne s'incrémente pas (il dépend de `checkGood` / `checkMultipleGoods`). Décision et alternative écartée documentées dans l'issue `[Événements] Exposer le nombre de messages et de goods par événement` (vakeo-expo#136).
- Montage : `withEventCounts` / `withEventCount` (`eventsService`), **jamais** dans `search` / `getEvent` — la route `PUT` réutilise `getEvent` puis `event.save()`, un objet plat la casserait. Les routes GET sont les seules à décorer.
- Deux agrégations groupées par page (`$match { trip, event: { $in: ids } }` + `$group`), pas une requête par événement. `event: { $in: ids }` exclut de fait le canal général (`event: null`).
- `toObject()` avant fusion : affecter un champ hors schéma sur un document mongoose est ignoré en mode strict, la valeur ne sortirait jamais en JSON.
- Index : `Good` porte désormais `{ trip: 1, event: 1 }` (le modèle n'avait **aucun** index) ; `Message` était déjà couvert par `{ trip, event, createdAt }`.
- Partie pure (fusion des deux jeux de résultats, forme à zéro) dans `utils/eventCounts.mjs` + test : la seule partie du chemin testable sans DB.
- Le non-lu reste hors périmètre : déjà servi par `GET /trips/:tripId/conversations` (`unreadCount`), et par siège donc jamais persistable.

## encodedId persiste sur Trip (fix duplications)

- **Probleme** : `encodeId` (AES-256-GCM, IV aleatoire) n'etait pas idempotent — deux mints du meme trip donnaient deux strings valides mais distinctes. Le front memorisant des couples (encodedId, token), un meme trip partage/joint plusieurs fois creeait des entrees dupliquees.
- **Decision (option A, persiste)** : champ `Trip.encodedId` (String, unique, **sparse** — obligatoire pour que les trips legacy sans le champ ne violent pas l'index unique). Minte une seule fois par hook `pre("save")` dans tripModel, jamais regenere.
- Contrat : **tous les points qui servent un encodedId lisent le champ persiste** — POST /trips (creation), GET /trips/:tripId (inclus via toObject), resolution des join tokens (`tokens.mjs`). `batchHydrate` continue d'echoyer l'id envoye par le client. **Jamais de `encodeId(trip._id)` en route** : c'est le bug.
- Trips legacy sans champ : `tripService.getOrCreateEncodedId(trip)` mint + persiste paresseusement a la volee (update atomique `$exists`-garde, first-write-wins, les perdants relisent le gagnant).
- Backfill one-shot : `node scripts/backfillEncodedIds.mjs` (meme garde `$exists`, sur a lancer pendant que l'API tourne ; exit 1 s'il reste des trips sans champ).
- Les ancres : le resolve reste `decodeId` (chiffrement aleatoire conserve — la stabilite vient de la persistance, pas du determinisme). Une rotation de `OBFUSCATION_KEY` casserait toujours les ids stockes cote front, mais le champ en base permettrait un jour de resoudre par lookup DB.
## Reactions sur les messages (v3)

- Modele : sous-docs `reactions: [{ emoji, users: [TripUserId] }]` dans `Message` — le count se deduit de `users.length`, pas de champ denormalise.
- Whitelist stricte cote service (`ALLOWED_REACTIONS`, messageService) : thumbs up `\u{1F44D}`, thumbs down `\u{1F44E}`, red heart `\u{2764}\u{FE0F}` (**avec le variation selector FE0F — le front doit envoyer exactement cette string**), tears of joy `\u{1F602}`, crying `\u{1F622}`. Hors whitelist → 422.
- Routes membre uniquement : `POST`/`DELETE /trips/:tripId/messages/:messageId/reactions`, body `{ emoji }` (DELETE accepte aussi `?emoji=` pour les clients qui droppent le body). Idempotents (`$addToSet`/`$pull`), reponse `{ reactions }` a jour. Message inconnu → 404.
- Race premier react : deux updates (attach du sous-doc, puis `$addToSet`) avec repli si une requete concurrente a pose l'emoji entre les deux ; d'eventuels doublons d'entree `emoji` ne cassent rien mais ne sont pas dedoublonnes a la lecture.
- La projection de `search` inclut `reactions` (piege des projections : pensez a l'ajouter aux futures projections).
## Signalements de contenu (v3)

- **Collection dediee `ContentReport`**, pas un tableau embarque dans le document signale : l'index unique partiel `(subjectType, subjectId, reporter)` rend l'anti-doublon atomique ; aucun chemin `reports` ne peut fuiter dans une projection du document (l'auteur signale ne doit jamais savoir qui l'a signale) ; les signalements survivent a la suppression dure du document (les messages partent en `findOneAndDelete`) ; la file de moderation est une query indexee `(trip, createdAt)`, sans jointure sur les sujets.
- **Le sujet est polymorphe** : `subjectType` ∈ `message|event|trip|tripUser|tripStop|poll|link|good` (`CONTENT_REPORT_SUBJECTS`). L'art. 16 du DSA vise tout « element d'information specifique », pas les messages : un nom d'event, un pseudo ou un avatar sont du meme regime. Pas de `ref` mongoose sur `subjectId` : le modele est resolu par `services/contentReportService.mjs` (`SUBJECTS`), qui porte aussi la projection, l'extraction du texte snapshotte et la detection de l'auteur.
- **Deux canaux, un seul service** : `POST /trips/:tripId/reports` (membre, `{ subjectType, subjectId, reason, comment? }`) et `POST /reports` (public, art. 16). **Pas d'alias par type** : le chat poste sur la route generique avec `subjectType: "message"` — une seule surface a tester et a documenter, quitte a ce que le client connaisse le vocabulaire des sujets.
- `reason` ∈ `CONTENT_REPORT_REASONS` (`spam`, `harassment`, `illicit`, `other`) — des cles, le front porte les libelles FR/EN. `comment` optionnel, trimme, ≤ 500 chars, vide → `null`. Type de sujet ou motif hors whitelist / mauvais type / trop long → 422. Sujet inconnu, hors du trip ou id malforme → 404. Signaler **son propre** contenu → 403 (auteur detecte par `SUBJECTS[type].owners` : `message.user`, `event.owners`, `poll|good|tripStop.createdBy`, le siege lui-meme ; `trip` et `link` n'ont pas de createur, donc pas de garde).
- **Idempotent par membre** : 201 sur un nouveau signalement, 200 avec `alreadyReported: true` (le signalement existant est renvoye) quand l'index unique encaisse un E11000 — pas de chemin d'erreur cote front pour l'anti-doublon.
- **Canal public** `POST /reports` (sans token de siege, rate limit dedie **5 req/min/IP**) : le trip est **derive du sujet** (jamais fourni par l'appelant), et la reponse est **uniforme — 202 `{ received: true }` y compris pour un id inconnu, malforme ou non scopable** : l'endpoint ne doit pas etre un oracle d'existence. `tripUser` n'est **pas resolvable sans contexte de trip** (un siege ne reference pas son trip) : signale silencieusement ignore sur ce canal. `reporter: null` => pas d'anti-doublon possible : plusieurs signalements anonymes du meme sujet restent des lignes distinctes, et **ils ne justifient jamais une decision seuls** (N anonymes peuvent etre une seule personne).
- `subjectText` = snapshot du contenu au moment du signalement (l'auteur peut supprimer ou editer juste apres ; la preuve doit rester), plafonne a 500 chars. `status` ∈ `pending|reviewed|dismissed`, defaut `pending` : le workflow de moderation lui-meme n'est pas implemente.
- **`reportedByMe`** : les listes de messages (`search`) renvoient ce booleen pour l'appelant authentifie — une query `distinct` indexee par listing, aucune pour un anonyme. `search` prend donc un 5e parametre `viewerId`. Le filtre est `(subjectType: "message", reporter: viewerId)`, donc un signalement anonyme ne rend jamais le flag vrai. Pour les autres types il n'y a pas de flag par objet : passer par une query `reports/mine` quand l'UI les exposera.
- **File de moderation volontairement non exposee** : lister les signalements exige une identite privilegiee (organisateur / support) que v3 n'a pas (identite = siege, cf. `requireSeatOwnership`). L'ouvrir aux membres exposerait les signaleurs. A cabler dans le dev dedie : `GET /trips/:tripId/reports` derriere une garde dediee — l'index `(trip, createdAt)` est deja la pour ca.
## Secrets Bruno (collections API)

- Les fichiers `bruno/environments/*.bru` ne contiennent **jamais** de valeurs de credentials : `apiKey` et `seatToken` sont declares dans `vars:secret` — valeurs stockees uniquement dans le store local chiffre de Bruno (OS-level), jamais ecrites dans le fichier ni exportees. Chaque dev / env re-saisit ses valeurs dans l''app une fois.
- Ne jamais committer de token ou cle API dans un `.bru` — l''historique git les rend grillables (rotation obligatoire sinon).
## Link preview v3 (POST /v3/link-preview)

- Le endpoint v1 (`routes/link-preview.mjs`) a été supprimé avec la v1. Logique dans `services/linkPreviewService.mjs`, route = delegation. Pas de trip scope : ouvert derriere la cle API + rate limit dedie **20 req/min/IP** (le global 1000/15min est trop leger pour un scraper).
- **SSRF** : `resolvePublicAddress` (dns.lookup + `isPrivateAddress`) rejette loopback, privees 10/172.16/192.168, CGNAT 100.64/10, link-local 169.254/16 (metadata cloud), multicast, et leurs equivalents IPv6. Passe aussi a la lib via `resolveDNSHost` → chaque redirect revalide. 403 `ForbiddenError` si vise ; 422 si URL mal formee ou host non resolvable (v1 renvoyait 500, corrige).
- **Anti-bot (booking.com & co)** : 2 profils navigateur reels (Chrome complet avec sec-fetch headers, puis Safari) — essai 1, si le titre matche les `DENIED_KEYWORDS` (murs Cloudflare, "Just a moment", captcha...) on retente avec le profil 2. Si tout est rebute : **carte fallback** `{ title: domaine, fallback: true }` — le front rend toujours quelque chose. Timeout 10s par essai (v1 : 30s).
- Redirections : `manual` + `isSameSiteRedirect` — https **uniquement** (pas de downgrade http), meme hote, variantes www, et sous-domaines de la racine du site (booking bascule fr.booking.com / secure.booking.com ; le www initial est retire pour le check de suffixe), cible revalidee par le garde DNS a chaque hop. Testee unitairement (`isSameSiteRedirect` exportee).
- Tests : `services/linkPreviewService.test.mjs` (17 cas `isPrivateAddress` dont IPv6 mapped, retry profil 2 simule booking, fallback, 422/403) + `routes/v3/linkPreview.test.mjs` (200/422/403). Le comportement REEL contre booking.com est hors portee des unites (lib mockee) — a verifier en integration manuelle.
- **Deps** : `link-preview-js` pinné `^4.0.4` minimum (fix securite lib) — l''interface (`resolveDNSHost`, `handleRedirects`...) est inchangee, verifier le .d.ts si future upgrade majeure.
- Si le taux de fallback reste eleve : prochaines etapes possibles = fetch maison + `getPreviewFromContent` (la lib v4 permet de parser du HTML pre-fetche, ex. via un proxy residentiel) ou un renderer headless type puppeteer — plus lourd.
## Geocoding v3 (POST /v3/geocode)

- Le endpoint v1 (`routes/geocode.mjs`) a été supprimé avec la v1. Route = delegation pure ; validation, cache et selection de provider vivent dans `services/geocoding/index.mjs`.
- **Mapbox par defaut** (Search Geocoding v6) : `MAPBOX_ACCESS_TOKEN` en env, lu au moment de l'appel — pas de fail-fast au demarrage (un token absent ne doit pas casser dev/tests), erreur claire si appel sans token. **A ajouter aux env de prod au deploy.** Nominatim (instance publique OSM, usage policy ~1 req/s + blocages — le "gratuit mais problematique en prod") reste derriere `setGeocodingProvider("nominatim")`, non utilise par defaut.
- Securite : **POST** (l'adresse, donnee de voyage semi-sensible, ne transite pas dans les logs morgan contrairement a un GET query) ; validation cote service (string non vide, <= 300 chars apres trim → 422 `InvalidError`) ; rate limit dedie **30 req/min/IP** ; timeout 5s sur le fetch sortant (`AbortSignal.timeout`) ; reponses non-200 du provider → 500 generique via errorMiddleware (pas de fuite d'internes).
- Cache memoire TTL 24h, plafonne a 500 entrees, cle = adresse trimmee ; a l'insert, purge des entrees expirees d'abord puis eviction FIFO. Les resultats vides ne sont pas caches (retry possible chez le provider). Les appels en vol sur la meme adresse sont dedoublonnes (map `inFlight`) : un burst ne hit le provider qu'une fois. Amortit le quota Mapbox (free tier 100k/mois).
- **Plafond `MAX_IN_FLIGHT` (50) sur la map `inFlight`** (review PR #78) : clee par des adresses non fiables, elle vivrait sinon au max une fenetre de timeout (5s) SANS borne — un flood d'adresses uniques depuis plusieurs IP (le limiter 30 req/min est par IP, la concurrence agregree est non bornee) fait fuiter la memoire ET lance des appels Mapbox paralleles non bornes (factures au requete). Au-dela du cap : rejet 503 (`ServiceUnavailableError`, nouvelle erreur dans `utils/errors.mjs`) AVANT l'appel provider — pas de fallback direct-sans-dedup, le cap protege surtout les appels sortants, pas juste la memoire. Le dedup reste valable pour une adresse deja en vol meme a saturation.
- Contrat de reponse refondu (cassant pour le front, les deux providers alignes) : `data` = **liste (max 5 : constante partagee `GEOCODE_MAX_RESULTS` (`utils/constants.mjs`) passee en `limit` aux providers, cap ENFORCEE une seule fois cote service — `slice(0, GEOCODE_MAX_RESULTS)` dans `services/geocoding/index.mjs` apres l'appel provider, les providers ne replicent plus le cap, un futur provider ne peut pas casser la forme documentee ; pas de confiance au parametre seul ; ordre de pertinence)** de `{ coordinates: [lon, lat], displayName, provider }`. Chaque item est garanti placable : coordonnees exploitables — features sans geometrie (mapbox), entrees nulles et paires NaN (les deux providers) sont droppees. Le compactage de l'enveloppe provider est factorise dans `compactArray` (`utils/validator.mjs`) : conteneur non-tableau ou entrees nulles → liste vide — un payload 200 degenere ne fait jamais de 500 (reviews PR #80). Liste vide = aucun resultat — le sentinel `displayName: "No results"` avec `coordinates: []` est retire ; toujours pas de 404. Le front testait jusqu'ici la longitude/latitude pour detecter l'absence de resultat : il doit desormais tester une liste vide.

## Consentements RGPD sur les sièges (art. 9)

- Les restrictions alimentaires (halal, casher, végan) sont des données de l'**art. 9 RGPD** : le siège porte `TripUser.consent = { cgu?: { version, acceptedAt, revokedAt }, restrictions?: { … } }` — un enregistrement par scope, **pas un historique**. Un journal append-only a été écrit puis **retiré** : la porte de ré-acceptation n'a besoin que de la version courante, et accumuler les acceptations périmées est de la conservation que l'art. 5(1)(e) demande d'éviter. Pour « qui doit encore accepter la v2 ? » l'objet est même plus simple qu'un journal : `{ "consent.cgu.version": { $ne: "2" } }`, indexable.
- **La forme lue est la forme écrite** : le front renvoie l'objet qu'il a lu, donc un consentement rejoué est un no-op et les routes n'ont aucun mapping. Plus de transform de sérialisation (il n'y a plus d'historique à masquer) : `consent` sort tel quel dans `GET /trips/:tripId/users/:tripUserId` et dans les sièges populés de `GET /trips/:id` (vérifié par test, `trip.toObject()` sérialise les sièges populés).
- **`version` est une chaîne opaque** : le front envoie `"1"`. La caster en nombre lui ferait relire `1 !== "1"` et redemanderait le consentement à chaque lancement, sur tous les appareils. Non-string / vide / > 50 chars → 422. `CONSENT_SCOPES = ["cgu", "restrictions"]` (`utils/consents.mjs`), scope inconnu → 422 ; le schéma mongoose est lui aussi strict (un scope sans chemin est droppé).
- **Absence ≠ retrait** : pas d'enregistrement = « jamais demandé » ; `revokedAt` renseigné = retiré (art. 7(3)). L'objet imbriqué garde cette distinction, contrairement à un `consent.cgu = null` qui l'effacerait.
- **Les dates sont déclarées par le client** (la date d'acceptation vit dans son MMKV et est renvoyée à chaque join) : `notInFuture` ramène `acceptedAt` et `revokedAt` à `now` si elles sont dans le futur — horloge fausse ou hostile ne doivent pas dater un événement de consentement dans le futur.
- **Idempotence portée par `applyConsent`**, pas par les routes : rejouer la version active ne bouge pas `acceptedAt` (c'est la preuve), une nouvelle version remplace l'enregistrement, un retrait estampille `revokedAt` une seule fois, re-accepter après retrait repart sur une acceptation neuve, retirer un scope jamais accepté est un no-op (pas une erreur). Un résultat vide n'est jamais stocké : le champ reste absent plutôt qu'un `{}`, sinon l'absence cesse de vouloir dire « jamais demandé ». Le garde est répété aux trois points d'écriture (claim, `setConsent`/`buildTripUser`, PUT — ce dernier l'avait manqué, review PR #83).
- **Valider avant d'écrire** : `normalizeConsent` (`utils/consents.mjs`) valide et normalise un payload sans l'appliquer ; `POST /trips` et `POST /trips/:tripId/join` l'appellent **avant la première écriture**. Sinon un payload invalide lève après `claimSeat` — le siège est réclamé mais le client ne reçoit jamais son token, donc un siège définitivement perdu — et après `switchSeat`, le membre perd le siège qu'il occupait. `applyConsent` n'applique plus que des payloads déjà validés.
- **Un `consent` dans une entrée de siège est refusé (422)**, sur `POST /trips` comme sur `POST /trips/:tripId/users/bulk` : un consentement est donné par le porteur du siège, jamais par celui qui crée le siège. Accepté, un créateur pourrait pré-estampiller un enregistrement forgé sur un siège réclamé plus tard, et le replay de ce porteur no-opérait dessus (la fausse preuve resterait).
- Trois points d'écriture, aucun endpoint dédié : `POST /trips` (`consent` attaché au siège du créateur — première entrée de `users` — donc dans l'écriture qui le crée), `POST /trips/:tripId/join` (**dans l'écriture du claim elle-même** : `claimSeat` accepte un `consent` et l'écrit avec le token, `switchSeat` le transmet au claim du siège cible dans sa transaction — **jamais sur le siège quitté**, qui retourne au pool), `PUT /trips/:tripId/users/:tripUserId` (même `save()` que les champs du siège). Enregistrer le consentement *après* le claim laisserait sinon un siège réclamé dont le token n'est jamais rendu (403 « already taken » à chaque essai) ou, en switch, priverait le membre du siège qu'il vient de quitter : l'échec de l'écriture du consentement doit annuler le claim. Un siège libre n'a pas de consentement (`releaseSeat` l'efface, `addSeatsToTrip` refuse celui d'un tiers), donc le payload du claim est l'enregistrement complet, sans fusion à faire. `setConsent` (read-modify-write) ne sert plus qu'au chemin « je rejoins le siège que j'occupe déjà », où aucune écriture d'identité n'a lieu ; la concurrence réelle y est un client depuis un appareil, et un doublon perdu est renvoyé au join suivant.
- **Aucun blocage serveur, et deux scopes jamais fusionnés** : refuser le partage des restrictions n'empêche pas le PUT (le front envoie `restrictions: []` + retrait daté) ; CGU et art. 9 restent deux cases distinctes, une case unique rendrait le consentement art. 9 non libre (art. 7(4)) et non explicite (art. 9(2)(a)).
- **Effacement à la libération d'un siège** : `releaseSeat` (`tripUserService`) `$unset` `token` **et** `restrictions` **et** `consent` dans le même update — un siège redevenu libre ne transmet ni préférences art. 9 ni enregistrement de consentement au suivant (le siège est un créneau, pas une personne). Le `leave` et la libération du siège quitté par `switchSeat` passent tous deux par cette fonction, donc aucun des deux ne peut régresser isolément.
- **Limite assumée** : un `consent.cgu` par siège n'est **pas** une preuve art. 7 — un siège est pseudonyme, transférable, et meurt avec le voyage. C'est un best effort à ne pas survendre à un DPO ; la preuve nominative demande `UserAccount`.
- Tests : `utils/consents.test.mjs` (toute la logique pure — idempotence, retrait, clamp, version string, scope inconnu 422, dates invalides), `services/tripUserService.test.mjs` (modèle, sérialisation des sièges populés, cast mongoose du PUT), `routes/v3/trips.test.mjs` + `routes/v3/tripUsers.test.mjs` (avec/sans consent, retrait, ancien client). **Dates de test relatives** : une date fixe dans le futur est clampée et fait échouer le test.
- Piège ESM : `routes/v3/trips.test.mjs` mocke `tripUserService` — tout nouvel export importé par la route (ici `setConsent`) doit figurer dans le mock, sinon Jest échoue au chargement de l'import nommé.

## Suivis ouverts

- Migrer les routes v3 restantes vers `loadTripContext` + `buildNextCursor` (voir sections dédiées) — opportuniste, au fil des PR.
- Lancer `node scripts/backfillEncodedIds.mjs` en prod apres le deploy (les appels tokens auto-guerissent le reste opportunistement).
- Vérification manuelle en conditions réelles : transactions tripStops (créations concurrentes à 49 stops), batch hydrate.
- Pas de test couvrant le curseur des messages contre une vraie query (service mocké).
- Moderation des signalements = **dev dedie** (hors de la PR signalement) : app admin + collection `AdminUser` (l'auth ne peut pas etre un siege ni l'API key globale, qui est publique cote client), file `GET` des signalements (filtrable par `subjectType`), actions de decision (tombstone `Message.moderation` plutot qu'une suppression dure, et c'est l'expose des motifs de l'art. 17 DSA ; a generaliser pour les autres sujet types), `reporterEmail` pour l'accuse de reception de l'art. 16, retention/purge. La collection, ses index et le snapshot `subjectText` sont deja en place pour ce dev.
- Verifier en integration : fallback E11000 (double signalement d'un meme siege), index partiel (plusieurs signalements anonymes sur un meme sujet doivent coexister), resolution de chaque `subjectType` contre une vraie base (`tripUser` notamment, qui passe par `Trip.exists`), et le 429 du rate limit derriere le proxy de prod (`TRUST_PROXY_HOPS`).
- Compteurs par événement : les deux agrégations de `eventsService` ne sont pas testées contre une vraie query (helpers purs testés, routes mockées) — vérification manuelle attendue sur un trip avec plusieurs événements.
- **Sièges orphelins à la suppression d'un voyage** : `deleteTrip` (`tripService.mjs:132`) supprime le Trip sans supprimer ses sièges ; leurs `restrictions` (art. 9) et leur `consent` resteraient en base, et l'utilisateur n'aurait aucun moyen d'exercer un effacement (plus de token, pas de compte). **Risque théorique aujourd'hui** : route jamais appelée par le front, la suppression de voyage n'est pas ouverte côté produit. À traiter par une cascade sur les `TripUser` du trip **le jour où la suppression est livrée**, pas avant. Le cas `leave` / changement de siège, lui, est réglé : `releaseSeat` efface `token`, `restrictions` et `consent` dans le même update.
- **Restrictions effacées lors d'un changement de siège (décision assumée)** : `switchSeat` libère l'ancien siège via `releaseSeat`, donc les restrictions et le consentement **ne suivent pas** vers le nouveau siège — ils sont perdus et doivent être ressaisis (le front redemandera le consentement, le back faisant foi). Arbitré avec le front : on accepte la perte, l'amélioration (recopie des champs vers le siège cible dans la transaction de `switchSeat`) se fera si le besoin remonte.
- UserAccount (comptes) : non prévu court terme ; si introduit, revoir `GET /`-like et `requireSeatOwnership`.
