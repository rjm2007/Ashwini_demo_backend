import { ValidationPipe } from "@nestjs/common";
import { NestFactory } from "@nestjs/core";
import { AppModule } from "./app.module";
import { json } from "express";
import helmet from "helmet";
import { NestExpressApplication } from "@nestjs/platform-express";
import { requireJwtSecret } from "./modules/auth/jwt-secret";

/**
 * Browser origins allowed to call this API.
 *
 * FRONTEND_URL may hold a comma-separated list (local dev plus the deployed
 * frontend). When it is unset the previous wide-open behaviour is kept, so
 * that an environment which has not been updated yet does not suddenly break —
 * but that is logged loudly, because `enableCors()` with no options emits
 * `Access-Control-Allow-Origin: *` and lets any site on the internet call
 * this API.
 */
function resolveCorsOrigins(): string[] | true {
  const configured = (process.env.FRONTEND_URL || "")
    .split(",")
    .map((o) => o.trim())
    .filter(Boolean);

  if (configured.length === 0) {
    // eslint-disable-next-line no-console
    console.warn(
      "[cors] FRONTEND_URL is not set — allowing all origins. Set FRONTEND_URL " +
        "to the frontend's URL (comma-separated for more than one) to lock this down."
    );
    return true;
  }
  return configured;
}

async function bootstrap() {
  // This function starts the API server with global validation and CORS.
  // Refuse to start without a strong JWT secret: an empty or short secret
  // lets anyone forge a token for any role.
  requireJwtSecret();
  const app = await NestFactory.create<NestExpressApplication>(AppModule);
  app.disable("x-powered-by");
  // Security headers. This is a JSON/PDF API used cross-origin by the frontend,
  // so resources may be read cross-origin (CORS still decides who may call).
  app.use(
    helmet({
      crossOriginResourcePolicy: { policy: "cross-origin" },
      contentSecurityPolicy: { directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"] } }
    })
  );
  app.enableCors({ origin: resolveCorsOrigins(), credentials: true });
  // Largest legitimate JSON body is a chat message with its context (< 100 KB).
  // Files go through multipart with their own limits.
  app.use(json({ limit: "1mb" }));
  app.useGlobalPipes(
    new ValidationPipe({
      whitelist: true,
      transform: true,
      forbidNonWhitelisted: true
    })
  );
  const port = Number(process.env.BACKEND_PORT || 3001);
  await app.listen(port);
}

bootstrap();
