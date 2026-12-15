import express from "express";
import mongoose from "mongoose";
import passport from "./config/passportConfig.mjs";
import routes from "./routes/index.mjs";
import cors from "cors";
import morgan from "morgan";
import config from "./config.mjs";
import connect from "./config/dbConfig.mjs";
import { handleError } from "./middlewares/errorMiddleware.mjs";
import rateLimit from "express-rate-limit";

const limiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 1000, // limit each IP to 1000 requests per windowMs
});

const app = express();
app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS) || 1);
app.use(limiter);
app.use(cors());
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
