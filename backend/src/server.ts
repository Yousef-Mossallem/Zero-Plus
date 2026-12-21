// backend/src/server.ts
// ==================================================================
// Zero Plus - Server Entry Point
// الملف اللي بيشغل السيرفر فعليًا
// ==================================================================

import "dotenv/config";
import { buildApp } from "./app.js";

const PORT = Number(process.env.PORT) || 4000;
const HOST = process.env.HOST || "0.0.0.0";

/** حد أعلى للإغلاق الرشيق: دورة مسح عالقة ما تمنعش العملية تخرج */
const SHUTDOWN_TIMEOUT_MS = Number(process.env.SHUTDOWN_TIMEOUT_MS) || 30_000;

async function start() {
  try {
    const app = await buildApp();

    let shuttingDown = false;
    const shutdown = async (signal: string) => {
      if (shuttingDown) return;
      shuttingDown = true;
      app.log.info({ signal }, "Shutting down server gracefully");

      const forceExit = setTimeout(() => {
        app.log.error(
          { signal, timeoutMs: SHUTDOWN_TIMEOUT_MS },
          "Graceful shutdown timed out; forcing exit",
        );
        process.exit(1);
      }, SHUTDOWN_TIMEOUT_MS);
      forceExit.unref();

      try {
        // onClose hooks: بيوقف الـ sweepers (بما فيها AI model sweeper)
        // قبل ما الـ prisma/redis يتقفلوا، وبعدها بيكمّل تسلسل الإغلاق العادي
        await app.close();
        clearTimeout(forceExit);
        process.exit(0);
      } catch (err) {
        app.log.error({ err, signal }, "Error during graceful shutdown");
        process.exit(1);
      }
    };

    process.once("SIGINT", () => void shutdown("SIGINT"));
    process.once("SIGTERM", () => void shutdown("SIGTERM"));

    await app.listen({ port: PORT, host: HOST });

    console.log(`
============================================================
  Zero Plus Backend is running!
============================================================
  Local:    http://localhost:${PORT}
  Health:   http://localhost:${PORT}/health
  Env:      ${process.env.NODE_ENV || "development"}
============================================================
    `);
  } catch (err) {
    console.error("Failed to start server:", err);
    process.exit(1);
  }
}

start();
