// ==================================================================
// Zero Plus - Prisma Plugin
// بيربط Fastify بقاعدة البيانات عن طريق Prisma Client
// ==================================================================

import fp from "fastify-plugin";
import { PrismaClient } from "@prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import type { FastifyPluginAsync } from "fastify";

// ------------------------------------------------------------------
// TypeScript Declaration Merging
// عشان TypeScript يعرف إن fastify.prisma موجود
// ------------------------------------------------------------------

declare module "fastify" {
  interface FastifyInstance {
    prisma: PrismaClient;
  }
}

// ------------------------------------------------------------------
// الـ Plugin نفسه
// ------------------------------------------------------------------

const prismaPlugin: FastifyPluginAsync = async (fastify) => {
  // --------------------------------------------------------------
  // Prisma PostgreSQL Driver Adapter
  // Prisma 7 يحتاج Adapter عند الاتصال بـ PostgreSQL
  // --------------------------------------------------------------

  // --------------------------------------------------------------
  // Optional local test tunnel.
  //
  // When DATABASE_TUNNEL_HOST is set, the TCP connection is made to that
  // local endpoint instead of the host inside DATABASE_URL, while TLS is
  // still negotiated end-to-end and verified against the real database
  // hostname. Used by the isolated security lab when direct egress to the
  // database port is blocked but an HTTP CONNECT proxy is available.
  //
  // Unset (the default) => behaviour is exactly the plain connection string.
  // --------------------------------------------------------------

  const tunnelHost = process.env.DATABASE_TUNNEL_HOST?.trim();

  let adapter: PrismaPg;

  if (tunnelHost) {
    const dbUrl = new URL(process.env.DATABASE_URL ?? "");

    adapter = new PrismaPg({
      host: tunnelHost,
      port: Number(process.env.DATABASE_TUNNEL_PORT || 5433),
      user: decodeURIComponent(dbUrl.username),
      password: decodeURIComponent(dbUrl.password),
      database: dbUrl.pathname.replace(/^\//, ""),
      ssl: {
        rejectUnauthorized: true,
        servername: dbUrl.hostname,
      },
    });

    fastify.log.info(
      `Prisma using local test tunnel ${tunnelHost}:${process.env.DATABASE_TUNNEL_PORT || 5433} -> ${dbUrl.hostname}`,
    );
  } else {
    adapter = new PrismaPg({
      connectionString: process.env.DATABASE_URL,
    });
  }

  const prisma = new PrismaClient({
    adapter,

    // في مرحلة التطوير ممكن تفتح اللوج عشان تشوف الـ Queries
    // log:
    //   process.env.NODE_ENV === 'development'
    //     ? ['query', 'info', 'warn', 'error']
    //     : ['error'],
  });

  // --------------------------------------------------------------
  // نتأكد إن الاتصال بقاعدة البيانات شغال
  // --------------------------------------------------------------

  try {
    await prisma.$connect();

    fastify.log.info("✅ Prisma connected to database successfully");
  } catch (error) {
    fastify.log.error("❌ Failed to connect to database");

    // لو فشل الاتصال، السيرفر ميكملش
    throw error;
  }

  // --------------------------------------------------------------
  // نضيف Prisma على الـ Fastify instance
  // --------------------------------------------------------------

  fastify.decorate("prisma", prisma);

  // --------------------------------------------------------------
  // لما السيرفر يقفل → نقفل اتصال قاعدة البيانات بشكل نظيف
  // --------------------------------------------------------------

  fastify.addHook("onClose", async (instance) => {
    await instance.prisma.$disconnect();

    instance.log.info("Prisma disconnected");
  });
};

// ------------------------------------------------------------------
// بنستخدم fastify-plugin عشان الـ decoration يبان
// في كل الـ plugins والـ routes
// ------------------------------------------------------------------

export default fp(prismaPlugin, {
  name: "prisma",
});
