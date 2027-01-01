import express from "express";
import mongoose from "mongoose";
import passport from "./config/passportConfig.mjs";
import routes from "./routes/index.mjs";
import adminRouter from "./routes/admin/index.mjs";
import cors from "cors";
import morgan from "morgan";
import config from "./config.mjs";
import connect from "./config/dbConfig.mjs";
import { handleError } from "./middlewares/errorMiddleware.mjs";
import rateLimit from "express-rate-limit";

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 1000, // limit each IP to 1000 requests per windowMs
  // Les seuls en-têtes de quota qui comptent sont ceux du limiteur réellement
  // atteint. Sans ça, une 429 du limiteur de login (limit=10) part avec un
  // X-RateLimit-Limit: 1000 contradictoire, posé par ce limiteur global.
  legacyHeaders: false,
});

const app = express();
// `0` est une valeur légitime (port publié directement : aucun en-tête de proxy
// n'est cru) et vient de config, validée au démarrage. Elle sert aussi de clé au
// limiteur de login : les deux lectures doivent rester la même valeur.
app.set('trust proxy', config.trustProxyHops);
app.use(limiter);
// Le back-office (admin.allinapp.fr) appelle l'API (api.allinapp.fr) en
// same-site mais cross-origin : il faut une origine explicite ET les credentials,
// sinon le navigateur jette le cookie de session. `origin: "*"` est interdit
// avec credentials, d'où une variable dédiée. Sans ADMIN_ORIGIN (dev, tests),
// on garde exactement le comportement d'avant : ouvert, sans credentials.
app.use(cors(config.adminOrigin ? { origin: config.adminOrigin, credentials: true } : {}));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));
app.use(passport.initialize());


connect();

if(config.environment !== 'development'){
  console.log("TODO: prepare production environment");
  app.use(morgan("common"));
}else{
  app.use(morgan("dev"));
}

// /health — hors auth, pour que Traefik puisse sonder l'upstream sans x-api-key.
// 503 tant que Mongo n'est pas connecté : un 200 sur une app incapable de servir
// ne vaudrait pas mieux que le 502 qu'on cherche à ne plus subir silencieusement.
app.get("/health", (req, res) => {
  const ready = mongoose.connection.readyState === 1;
  res.status(ready ? 200 : 503).json({ status: ready ? "ok" : "degraded" });
});

// Back-office — monté AVANT la garde `x-api-key` globale (D6) : cette clé est
// publique (embarquée dans l'app mobile), elle ne prouve donc rien sur un
// opérateur. /admin porte sa propre chaîne (cookie de session + CSRF) ; c'est
// aussi la raison pour laquelle les routes admin ne passent pas par `routes/index.mjs`.
app.use("/admin", adminRouter);

// Surface publique unique : /v3/… (routes/index.mjs monte la v3). L'ancienne forme
// /api/v3/… n'est PAS servie ici : c'est une adresse héritée, donc un problème de
// routage, et elle est réécrite par Traefik (`stripPrefix=/api` sur le routeur de
// compatibilité qui sert encore la build 3.1.1 et l'environnement d'integ).
app.use(
  "/",
  passport.authenticate("headerapikey", {
    session: false,
  }),
  routes
);

// Error handler must be declared last
app.use(handleError);

app.listen(config.port, () => {
  console.log(`Server for env : ${config.environment} is now running on port ${config.port}`);
});
