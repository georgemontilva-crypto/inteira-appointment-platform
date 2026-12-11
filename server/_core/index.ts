import { randomUUID } from "node:crypto";
import "./crypto-polyfill";
import "dotenv/config";
import express from "express";
import { createServer } from "http";
import net from "net";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { registerOAuthRoutes } from "./oauth";
import { emailAuthRouter } from "./auth-email";
import { appRouter } from "../routers";
import { createContext } from "./context";
import { serveStatic, setupVite } from "./vite";
import { expireTimedOutBatches } from "../credits";
import { retryPendingPayments } from "../paymentProcessor";
import { publicMediaUrl, storagePut } from "../storage";
import { applyHttpProtections, applyRateLimits, checkEnvironment, csrfGuard, ensureSecurityEventsTable, logSecurityEvent } from "./security";
import { loadStorageSwitch } from "../storageMigration";
import { ensurePrivateFilesTable, migrateLegacyDocuments, registerPrivateFileRoutes, relocatePrivateFiles, savePrivateFile, sniffMime } from "../privateFiles";
import { runAttendanceCron } from "../attendanceCron";
import { registerStripeRoutes } from "../stripe";
import { sdk } from "./sdk";

// Límite de subidas anónimas por IP y por hora.
// El registro de asesor sube hasta 4 archivos de una vez (foto, identificación,
// cédula y certificaciones), así que 10 daba para dos intentos escasos y un
// envío fallido agotaba la cuota.
const ANON_UPLOAD_MAX_PER_HOUR = 40;
const anonUploadLimit = new Map<string, { count: number; resetAt: number }>();

function isPortAvailable(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer();
    server.listen(port, () => {
      server.close(() => resolve(true));
    });
    server.on("error", () => resolve(false));
  });
}

async function findAvailablePort(startPort: number = 3000): Promise<number> {
  for (let port = startPort; port < startPort + 20; port++) {
    if (await isPortAvailable(port)) {
      return port;
    }
  }
  throw new Error(`No available port found starting from ${startPort}`);
}

async function runStartupMigrations() {
  try {
    const { getDb } = await import("../db");
    const db = await getDb();
    if (!db) return;

    // Ensure blockedDays table exists (migration 0007)
    const createBlockedDaysSQL = [
      "CREATE TABLE IF NOT EXISTS `blockedDays` (",
      "  `id` int AUTO_INCREMENT NOT NULL,",
      "  `professionalId` int NOT NULL,",
      "  `blockedDate` varchar(10) NOT NULL,",
      "  `reason` varchar(255),",
      "  `createdAt` timestamp NOT NULL DEFAULT (now()),",
      "  CONSTRAINT `blockedDays_id` PRIMARY KEY(`id`)",
      ")",
    ].join(" ");
    await db.execute(createBlockedDaysSQL);
    console.log("[Migration] blockedDays table ready");

    // Ensure users table has all required columns
    // Use INFORMATION_SCHEMA to check before adding (MySQL 5.x doesn't support IF NOT EXISTS)
    const columnsToAdd: Array<{ name: string; definition: string }> = [
      { name: "loginMethod", definition: "varchar(64) NULL" },
      { name: "phone",       definition: "varchar(20) NULL" },
      { name: "profileImage",definition: "text NULL" },
      { name: "bio",         definition: "longtext NULL" },
    ];

    // Get database name from connection
    const [dbNameRows] = await db.execute("SELECT DATABASE() as dbName") as any;
    const dbName = Array.isArray(dbNameRows) ? dbNameRows[0]?.dbName : dbNameRows?.dbName;

    for (const col of columnsToAdd) {
      try {
        const checkSQL = `SELECT COUNT(*) as cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = '${dbName}' AND TABLE_NAME = 'users' AND COLUMN_NAME = '${col.name}'`;
        const [rows] = await db.execute(checkSQL) as any;
        const count = Array.isArray(rows) ? rows[0]?.cnt : rows?.cnt;
        if (!count || Number(count) === 0) {
          await db.execute(`ALTER TABLE \`users\` ADD COLUMN \`${col.name}\` ${col.definition}`);
          console.log(`[Migration] Added column users.${col.name}`);
        }
      } catch (colErr: any) {
        console.warn(`[Migration] Could not add column ${col.name}:`, colErr?.message);
      }
    }

    // Ensure role column exists with correct enum
    try {
      const checkRoleSQL = `SELECT COUNT(*) as cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = '${dbName}' AND TABLE_NAME = 'users' AND COLUMN_NAME = 'role'`;
      const [roleRows] = await db.execute(checkRoleSQL) as any;
      const roleCount = Array.isArray(roleRows) ? roleRows[0]?.cnt : roleRows?.cnt;
      if (!roleCount || Number(roleCount) === 0) {
        await db.execute("ALTER TABLE `users` ADD COLUMN `role` enum('user','professional','admin') NOT NULL DEFAULT 'user'");
        console.log("[Migration] Added column users.role");
      }
    } catch (roleErr: any) {
      console.warn("[Migration] Could not add role column:", roleErr?.message);
    }

    console.log("[Migration] users table columns ready");

    // Ensure payments table exists
    await db.execute([
      "CREATE TABLE IF NOT EXISTS `payments` (",
      "  `id` int AUTO_INCREMENT NOT NULL,",
      "  `userId` int NOT NULL,",
      "  `stripePaymentId` varchar(255) NOT NULL,",
      "  `amount` decimal(10,2) NOT NULL,",
      "  `currency` varchar(3) DEFAULT 'MXN',",
      "  `status` enum('pending','succeeded','failed','canceled') DEFAULT 'pending',",
      "  `paymentType` enum('subscription','appointment') NOT NULL,",
      "  `appointmentId` int,",
      "  `subscriptionId` int,",
      "  `createdAt` timestamp NOT NULL DEFAULT (now()),",
      "  `updatedAt` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,",
      "  CONSTRAINT `payments_id` PRIMARY KEY(`id`),",
      "  UNIQUE KEY `payments_stripePaymentId_unique` (`stripePaymentId`)",
      ")",
    ].join(" "));
    console.log("[Migration] payments table ready");

    // FIX 1: Ensure subscriptionId column exists (tables created before this column was added)
    try {
      const [cols] = await db.execute(
        "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_NAME = 'payments' AND COLUMN_NAME = 'subscriptionId'"
      ) as any;
      const exists = Array.isArray(cols) ? cols.length > 0 : false;
      if (!exists) {
        await db.execute("ALTER TABLE `payments` ADD COLUMN `subscriptionId` int");
        console.log("[Migration] payments.subscriptionId column added");
      } else {
        console.log("[Migration] payments.subscriptionId column already exists");
      }
    } catch (colErr: any) {
      console.warn("[Migration] Could not add subscriptionId column:", colErr?.message);
    }

    // Ensure creditBatches table exists
    await db.execute([
      "CREATE TABLE IF NOT EXISTS `creditBatches` (",
      "  `id` int AUTO_INCREMENT NOT NULL,",
      "  `userId` int NOT NULL,",
      "  `amount` int NOT NULL,",
      "  `remaining` int NOT NULL,",
      "  `source` enum('plan_basic','plan_pro','individual_basic','individual_premium') NOT NULL,",
      "  `expiresAt` timestamp NOT NULL,",
      "  `expiredEarly` tinyint(1) DEFAULT 0,",
      "  `createdAt` timestamp NOT NULL DEFAULT (now()),",
      "  `updatedAt` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,",
      "  CONSTRAINT `creditBatches_id` PRIMARY KEY(`id`)",
      ")",
    ].join(" "));
    console.log("[Migration] creditBatches table ready");

    // Ensure creditTransactions table exists
    await db.execute([
      "CREATE TABLE IF NOT EXISTS `creditTransactions` (",
      "  `id` int AUTO_INCREMENT NOT NULL,",
      "  `userId` int NOT NULL,",
      "  `batchId` int,",
      "  `delta` int NOT NULL,",
      "  `reason` enum('purchase','consume','expire','refund') NOT NULL,",
      "  `appointmentId` int,",
      "  `description` varchar(255),",
      "  `createdAt` timestamp NOT NULL DEFAULT (now()),",
      "  CONSTRAINT `creditTransactions_id` PRIMARY KEY(`id`)",
      ")",
    ].join(" "));
    console.log("[Migration] creditTransactions table ready");

    // Ensure paymentQueue table exists
    await db.execute(`
      CREATE TABLE IF NOT EXISTS \`paymentQueue\` (
        \`id\` int NOT NULL AUTO_INCREMENT,
        \`stripeSessionId\` varchar(255) NOT NULL,
        \`userId\` int NOT NULL,
        \`productType\` varchar(64) NOT NULL,
        \`credits\` int NOT NULL,
        \`amount\` decimal(10,2) NOT NULL,
        \`currency\` varchar(3) DEFAULT 'MXN',
        \`status\` enum('pending','processing','completed','failed') DEFAULT 'pending',
        \`attempts\` int DEFAULT 0,
        \`lastError\` text,
        \`processedAt\` timestamp NULL,
        \`createdAt\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
        \`updatedAt\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (\`id\`),
        UNIQUE KEY \`paymentQueue_stripeSessionId_unique\` (\`stripeSessionId\`)
      )
    `);
    console.log("[Migration] paymentQueue table ready");

    // Ensure professionals.tier column exists
    try {
      const [tierCols] = await db.execute(
        "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'professionals' AND COLUMN_NAME = 'tier'"
      ) as any;
      const tierExists = Array.isArray(tierCols) ? tierCols.length > 0 : false;
      if (!tierExists) {
        await db.execute("ALTER TABLE `professionals` ADD COLUMN `tier` ENUM('basic','pro') NOT NULL DEFAULT 'basic'");
        console.log("[Migration] professionals.tier column added");
      } else {
        console.log("[Migration] professionals.tier column already exists");
      }
    } catch (colErr: any) {
      console.warn("[Migration] Could not add tier column:", colErr?.message);
    }

    // Ensure professionals.identityDocUrl and documentNationality columns exist
    for (const col of [
      { name: "identityDocUrl",      definition: "TEXT NULL" },
      { name: "documentNationality", definition: "VARCHAR(100) NULL" },
    ]) {
      try {
        const [cols] = await db.execute(
          `SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'professionals' AND COLUMN_NAME = '${col.name}'`
        ) as any;
        const exists = Array.isArray(cols) ? cols.length > 0 : false;
        if (!exists) {
          await db.execute(`ALTER TABLE \`professionals\` ADD COLUMN \`${col.name}\` ${col.definition}`);
          console.log(`[Migration] professionals.${col.name} column added`);
        } else {
          console.log(`[Migration] professionals.${col.name} column already exists`);
        }
      } catch (colErr: any) {
        console.warn(`[Migration] Could not add professionals.${col.name}:`, colErr?.message);
      }
    }

    // Ensure appointments.penaltyAmount and penaltyType columns exist
    await db.execute("ALTER TABLE `appointments` ADD COLUMN IF NOT EXISTS `penaltyAmount` int DEFAULT 0").catch(() => {});
    await db.execute("ALTER TABLE `appointments` ADD COLUMN IF NOT EXISTS `penaltyType` ENUM('none','partial','full','credits_lost')").catch(() => {});
    console.log("[Migration] appointments penalty columns ready");

    // Ensure professionalPenalties table exists
    await db.execute([
      "CREATE TABLE IF NOT EXISTS `professionalPenalties` (",
      "  `id` int AUTO_INCREMENT NOT NULL,",
      "  `professionalId` int NOT NULL,",
      "  `appointmentId` int,",
      "  `amount` int NOT NULL,",
      "  `penaltyType` enum('partial','full') NOT NULL,",
      "  `reason` varchar(255),",
      "  `status` enum('pending','collected','waived') NOT NULL DEFAULT 'pending',",
      "  `createdAt` timestamp NOT NULL DEFAULT (now()),",
      "  CONSTRAINT `professionalPenalties_id` PRIMARY KEY(`id`)",
      ")",
    ].join(" ")).catch(() => {});
    console.log("[Migration] professionalPenalties table ready");

    // Ensure professionalWallet table exists
    await db.execute([
      "CREATE TABLE IF NOT EXISTS `professionalWallet` (",
      "  `id` int AUTO_INCREMENT NOT NULL,",
      "  `professionalId` int NOT NULL,",
      "  `balance` decimal(10,2) NOT NULL DEFAULT 0,",
      "  `pendingWithdrawal` decimal(10,2) NOT NULL DEFAULT 0,",
      "  `totalEarned` decimal(10,2) NOT NULL DEFAULT 0,",
      "  `totalWithdrawn` decimal(10,2) NOT NULL DEFAULT 0,",
      "  `createdAt` timestamp NOT NULL DEFAULT (now()),",
      "  `updatedAt` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,",
      "  CONSTRAINT `professionalWallet_id` PRIMARY KEY(`id`),",
      "  UNIQUE KEY `professionalWallet_professionalId_unique` (`professionalId`)",
      ")",
    ].join(" ")).catch(() => {});
    console.log("[Migration] professionalWallet table ready");

    // Ensure professionalEarnings table exists
    await db.execute([
      "CREATE TABLE IF NOT EXISTS `professionalEarnings` (",
      "  `id` int AUTO_INCREMENT NOT NULL,",
      "  `professionalId` int NOT NULL,",
      "  `appointmentId` int NOT NULL,",
      "  `grossAmount` decimal(10,2) NOT NULL,",
      "  `commissionRate` decimal(5,4) NOT NULL,",
      "  `commissionAmount` decimal(10,2) NOT NULL,",
      "  `netAmount` decimal(10,2) NOT NULL,",
      "  `status` enum('pending','credited','reversed') NOT NULL DEFAULT 'credited',",
      "  `createdAt` timestamp NOT NULL DEFAULT (now()),",
      "  CONSTRAINT `professionalEarnings_id` PRIMARY KEY(`id`),",
      "  UNIQUE KEY `professionalEarnings_appointmentId_unique` (`appointmentId`)",
      ")",
    ].join(" ")).catch(() => {});
    console.log("[Migration] professionalEarnings table ready");

    // Ensure withdrawalRequests table exists
    await db.execute([
      "CREATE TABLE IF NOT EXISTS `withdrawalRequests` (",
      "  `id` int AUTO_INCREMENT NOT NULL,",
      "  `professionalId` int NOT NULL,",
      "  `amount` decimal(10,2) NOT NULL,",
      "  `clabe` varchar(18) NOT NULL,",
      "  `status` enum('pending','approved','rejected','paid') NOT NULL DEFAULT 'pending',",
      "  `adminNotes` longtext,",
      "  `requestedAt` timestamp NOT NULL DEFAULT (now()),",
      "  `processedAt` timestamp NULL,",
      "  `createdAt` timestamp NOT NULL DEFAULT (now()),",
      "  `updatedAt` timestamp NOT NULL DEFAULT (now()) ON UPDATE CURRENT_TIMESTAMP,",
      "  CONSTRAINT `withdrawalRequests_id` PRIMARY KEY(`id`)",
      ")",
    ].join(" ")).catch(() => {});
    console.log("[Migration] withdrawalRequests table ready");

    // Ensure withdrawalRequests has paymentMethod, paymentDetails, notes, paymentProof columns
    const wrExtraCols = [
      { name: "paymentMethod",  definition: "VARCHAR(50) NULL" },
      { name: "paymentDetails", definition: "TEXT NULL" },
      { name: "notes",          definition: "TEXT NULL" },
      { name: "paymentProof",   definition: "VARCHAR(1000) NULL DEFAULT NULL" },
    ];
    for (const col of wrExtraCols) {
      try {
        const [wrRows] = await db.execute(
          `SELECT COUNT(*) as cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'withdrawalRequests' AND COLUMN_NAME = '${col.name}'`
        ) as any;
        const wrCnt = Array.isArray(wrRows) ? wrRows[0]?.cnt : wrRows?.cnt;
        if (!wrCnt || Number(wrCnt) === 0) {
          await db.execute(`ALTER TABLE \`withdrawalRequests\` ADD COLUMN \`${col.name}\` ${col.definition}`);
          console.log(`[Migration] withdrawalRequests.${col.name} added`);
        }
      } catch (e: any) {
        console.warn(`[Migration] Could not add withdrawalRequests.${col.name}:`, e?.message);
      }
    }

    // Make clabe nullable — originally created NOT NULL but only used for CLABE transfers
    try {
      await db.execute(
        `ALTER TABLE \`withdrawalRequests\` MODIFY COLUMN \`clabe\` VARCHAR(255) NULL DEFAULT NULL`
      );
      console.log("[Migration] withdrawalRequests.clabe now nullable");
    } catch (e: any) {
      console.log("[Migration] withdrawalRequests.clabe modify failed:", e.message);
    }

    // Ensure pending_review in appointments status enum
    await db.execute(
      "ALTER TABLE `appointments` MODIFY COLUMN `status` ENUM('scheduled','completed','canceled','no-show','pending_review') DEFAULT 'scheduled'"
    ).catch(() => {});
    console.log("[Migration] appointments pending_review status ready");

    // Ensure in_progress in appointments status enum
    await db.execute(
      "ALTER TABLE `appointments` MODIFY COLUMN `status` ENUM('scheduled','in_progress','completed','canceled','no-show','pending_review') DEFAULT 'scheduled'"
    ).catch(() => {});
    console.log("[Migration] appointments in_progress status ready");

    // Ensure 'late' in penaltyType enums
    await db.execute(
      "ALTER TABLE `appointments` MODIFY COLUMN `penaltyType` ENUM('none','partial','full','credits_lost','late')"
    ).catch(() => {});
    await db.execute(
      "ALTER TABLE `professionalPenalties` MODIFY COLUMN `penaltyType` ENUM('partial','full','late') NOT NULL"
    ).catch(() => {});
    console.log("[Migration] penaltyType enums updated with 'late'");

    // Ensure daily in appointments videoCallType enum
    await db.execute(
      "ALTER TABLE `appointments` MODIFY COLUMN `videoCallType` ENUM('zoom','google_meet','daily') NOT NULL DEFAULT 'daily'"
    ).catch(() => {});
    console.log("[Migration] appointments videoCallType daily ready");

    // Ensure notifications table exists
    await db.execute(`CREATE TABLE IF NOT EXISTS \`notifications\` (
      \`id\` int NOT NULL AUTO_INCREMENT,
      \`userId\` int NOT NULL,
      \`type\` varchar(64) NOT NULL DEFAULT 'info',
      \`title\` varchar(255) NOT NULL,
      \`message\` text NOT NULL,
      \`link\` varchar(512),
      \`isRead\` tinyint(1) NOT NULL DEFAULT 0,
      \`createdAt\` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY (\`id\`),
      KEY \`notifications_userId_idx\` (\`userId\`)
    )`).catch(() => {});
    console.log("[Migration] notifications table ready");

    // Ensure notifications.link column exists
    try {
      await db.execute(
        `ALTER TABLE \`notifications\` ADD COLUMN \`link\` VARCHAR(500) NULL DEFAULT NULL`
      );
      console.log("[Migration] notifications.link column ready");
    } catch (e: any) {
      console.log("[Migration] notifications.link already exists:", e.message);
    }

    // Ensure notifications.audience column exists
    try {
      const [audCols] = await db.execute(
        "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'notifications' AND COLUMN_NAME = 'audience'"
      ) as any;
      const audExists = Array.isArray(audCols) ? audCols.length > 0 : false;
      if (!audExists) {
        await db.execute(
          "ALTER TABLE `notifications` ADD COLUMN `audience` ENUM('user','professional','all') NOT NULL DEFAULT 'user'"
        );
        console.log("[Migration] notifications.audience column added");
      } else {
        console.log("[Migration] notifications.audience column already exists");
      }
    } catch (audErr: any) {
      console.warn("[Migration] Could not add notifications.audience column:", audErr?.message);
    }

    // ── Eliminar FK constraint incorrecto en professionalAvailability ──────────
    const client = (db as any).$client;
    await new Promise<void>((resolve) => {
      client.execute(
        "ALTER TABLE professionalAvailability DROP FOREIGN KEY professionalAvailability_professionalId_fk",
        [],
        (err: any) => {
          if (err) console.log("[Migration] professionalAvailability FK already removed or not exists:", err?.message);
          else console.log("[Migration] professionalAvailability FK constraint removed");
          resolve();
        }
      );
    });

    await new Promise<void>((resolve) => {
      client.execute(
        "ALTER TABLE appointments DROP FOREIGN KEY appointments_professionalId_fk",
        [],
        (err: any) => {
          if (err) console.log("[Migration] appointments FK already removed:", err?.message);
          else console.log("[Migration] appointments professionalId FK removed");
          resolve();
        }
      );
    });

    // ── Administradores iniciales ────────────────────────────────────────────
    // Antes había correos fijos en el código que volvían a ser admin en cada
    // arranque (aunque se les quitara el rol desde el panel). Ahora los
    // administradores se gestionan desde el panel; ADMIN_EMAILS (opcional,
    // separados por coma) sirve solo para dar de alta al primero o recuperar
    // el acceso, y nunca promueve una cuenta cuyo correo no esté verificado.
    try {
      const iniciales = (process.env.ADMIN_EMAILS ?? "")
        .split(",").map((e) => e.trim().toLowerCase()).filter((e) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e));
      for (const correo of iniciales) {
        await new Promise<void>((resolve) => {
          (db as any).$client.execute(
            "UPDATE `users` SET `role` = 'admin' WHERE LOWER(`email`) = ? AND `role` != 'admin' AND `emailUnverified` = 0",
            [correo],
            (err: any, r: any) => {
              if (err) console.warn("[Admin] No se pudo aplicar ADMIN_EMAILS:", err?.message);
              else if (r?.affectedRows > 0) console.log("[Admin] Rol de administrador asignado por ADMIN_EMAILS");
              resolve();
            }
          );
        });
      }
    } catch (adminErr: any) {
      console.warn("[Admin] ADMIN_EMAILS:", adminErr?.message);
    }

    // Ensure specialties.icon column exists
    try {
      const [sIconCols] = await db.execute(
        "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'specialties' AND COLUMN_NAME = 'icon'"
      ) as any;
      const sIconExists = Array.isArray(sIconCols) ? sIconCols.length > 0 : false;
      if (!sIconExists) {
        await db.execute("ALTER TABLE `specialties` ADD COLUMN `icon` VARCHAR(50) NULL DEFAULT NULL");
        console.log("[Migration] specialties.icon column added");
      }
    } catch (e: any) {
      console.warn("[Migration] Could not add specialties.icon column:", e?.message);
    }

    // Ensure specialties.imageUrl column exists
    try {
      const [sImgCols] = await db.execute(
        "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'specialties' AND COLUMN_NAME = 'imageUrl'"
      ) as any;
      const sImgExists = Array.isArray(sImgCols) ? sImgCols.length > 0 : false;
      if (!sImgExists) {
        await db.execute("ALTER TABLE `specialties` ADD COLUMN `imageUrl` VARCHAR(500) NULL DEFAULT NULL");
        console.log("[Migration] specialties.imageUrl column added");
      } else {
        console.log("[Migration] specialties.imageUrl column already exists");
      }
    } catch (e: any) {
      console.warn("[Migration] Could not add specialties.imageUrl column:", e?.message);
    }

    // Ensure professionals.slug column exists and backfill existing rows
    try {
      const [pSlugCols] = await db.execute(
        "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'professionals' AND COLUMN_NAME = 'slug'"
      ) as any;
      const pSlugExists = Array.isArray(pSlugCols) ? pSlugCols.length > 0 : false;
      if (!pSlugExists) {
        await db.execute("ALTER TABLE `professionals` ADD COLUMN `slug` VARCHAR(255) NULL UNIQUE");
        console.log("[Migration] professionals.slug column added");
      }
      const { slugifyName } = await import("../db");
      const noSlugRows = await new Promise<any[]>((resolve) => {
        client.execute(
          `SELECT p.id, u.name
           FROM professionals p
           LEFT JOIN users u ON p.userId = u.id
           WHERE p.slug IS NULL OR p.slug = ''`,
          [],
          (err: any, results: any) => {
            if (err) { console.error("[Migration] professionals slug select:", err?.message); resolve([]); }
            else resolve(Array.isArray(results) ? results : []);
          }
        );
      });
      if (noSlugRows.length > 0) {
        const usedSlugs = await new Promise<Set<string>>((resolve) => {
          client.execute(
            "SELECT slug FROM professionals WHERE slug IS NOT NULL AND slug != ''",
            [],
            (err: any, results: any) => {
              const rows = Array.isArray(results) ? results : [];
              resolve(new Set(rows.map((r: any) => r.slug as string).filter(Boolean)));
            }
          );
        });
        for (const row of noSlugRows) {
          const name = (row.name as string) || `profesional-${row.id}`;
          const base = slugifyName(name);
          let slug = base;
          let suffix = 1;
          while (usedSlugs.has(slug)) slug = `${base}-${++suffix}`;
          usedSlugs.add(slug);
          await new Promise<void>((resolve) => {
            client.execute(
              "UPDATE `professionals` SET `slug` = ? WHERE `id` = ?",
              [slug, row.id],
              (err: any) => {
                if (err) console.warn(`[Migration] professionals slug id=${row.id}:`, err?.message);
                else console.log(`[Migration] professionals.slug="${slug}" id=${row.id}`);
                resolve();
              }
            );
          });
        }
      } else {
        console.log("[Migration] professionals.slug: all rows already have slugs");
      }
    } catch (e: any) {
      console.warn("[Migration] Could not add/backfill professionals.slug:", e?.message);
    }

    // Ensure specialties.slug column exists and backfill existing rows
    try {
      const [sSlugCols] = await db.execute(
        "SELECT COLUMN_NAME FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'specialties' AND COLUMN_NAME = 'slug'"
      ) as any;
      const sSlugExists = Array.isArray(sSlugCols) ? sSlugCols.length > 0 : false;
      if (!sSlugExists) {
        await db.execute("ALTER TABLE `specialties` ADD COLUMN `slug` VARCHAR(255) NULL UNIQUE");
        console.log("[Migration] specialties.slug column added");
      }
      // Backfill slugs for rows where slug IS NULL
      const { slugifyName } = await import("../db");
      const [noSlugRows] = await db.execute(
        "SELECT id, name FROM `specialties` WHERE `slug` IS NULL OR `slug` = ''"
      ) as any;
      const rows = Array.isArray(noSlugRows) ? noSlugRows : [];
      for (const row of rows) {
        const slug = slugifyName(row.name as string);
        await new Promise<void>((resolve) => {
          client.execute(
            "UPDATE `specialties` SET `slug` = ? WHERE `id` = ?",
            [slug, row.id],
            (err: any) => {
              if (err) console.warn(`[Migration] Could not set slug for specialty ${row.id}:`, err?.message);
              else console.log(`[Migration] specialties.slug set: "${slug}" for id=${row.id}`);
              resolve();
            }
          );
        });
      }
      if (rows.length === 0) console.log("[Migration] specialties.slug all rows already have slugs");
    } catch (e: any) {
      console.warn("[Migration] Could not add/backfill specialties.slug column:", e?.message);
    }


    // (Se quitó un 'ajuste de una sola vez' que en realidad corría en cada
    // arranque y le pagaba al asesor cualquier cita 'no-show' sin ganancia
    // registrada. El cierre de asistencia ya registra cada caso.)

    // Idempotent: ensure every professional has a professionalWallet row
    try {
      await new Promise<void>((resolve) => {
        client.execute(
          `INSERT IGNORE INTO professionalWallet (professionalId, balance, pendingWithdrawal, totalEarned, totalWithdrawn)
           SELECT id, 0, 0, 0, 0 FROM professionals
           WHERE id NOT IN (SELECT professionalId FROM professionalWallet)`,
          [],
          (err: any) => {
            if (err) console.error("[Migration] professionalWallet seed failed:", err?.message);
            resolve();
          }
        );
      });
    } catch (e: any) {
      console.error("[Migration] professionalWallet seed error:", e?.message);
    }

    // Drop FK reviews_professionalId_fk if it points to a non-existent table
    try {
      await new Promise<void>((resolve) => {
        client.execute(
          `ALTER TABLE reviews DROP FOREIGN KEY reviews_professionalId_fk`,
          [],
          (err: any) => {
            if (err) console.log("[Migration] reviews FK already removed or not exists:", err.message);
            else console.log("[Migration] reviews_professionalId_fk removed");
            resolve();
          }
        );
      });
    } catch (e) {}

    // Ensure reviews.appointmentId allows NULL and drop unique constraint (idempotent)
    await new Promise<void>((resolve) => {
      client.execute(
        "ALTER TABLE reviews MODIFY COLUMN appointmentId INT NULL",
        [],
        (err: any) => { if (err) console.error("[Migration] reviews appointmentId nullable:", err?.message); resolve(); }
      );
    });
    await new Promise<void>((resolve) => {
      client.execute(
        "ALTER TABLE reviews DROP INDEX reviews_appointmentId_unique",
        [],
        (err: any) => { if (err && !String(err).includes("check that column/key exists")) console.error("[Migration] reviews drop unique:", err?.message); resolve(); }
      );
    });

    // ── Credit reservation system ─────────────────────────────────────────────
    // Add reservedAmount column to creditBatches — use INFORMATION_SCHEMA (IF NOT EXISTS not supported on all TiDB versions)
    try {
      const [raRows] = await db.execute(
        `SELECT COUNT(*) as cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'creditBatches' AND COLUMN_NAME = 'reservedAmount'`
      ) as any;
      const raExists = Array.isArray(raRows) ? Number(raRows[0]?.cnt) > 0 : Number(raRows?.cnt) > 0;
      if (!raExists) {
        await db.execute("ALTER TABLE `creditBatches` ADD COLUMN `reservedAmount` INT NOT NULL DEFAULT 0");
        console.log("[Migration] creditBatches.reservedAmount column added");
      } else {
        console.log("[Migration] creditBatches.reservedAmount column already exists");
      }
    } catch (e: any) {
      console.warn("[Migration] Could not add reservedAmount column:", e?.message);
    }

    // Expand creditTransactions reason enum to include reservation states
    await db.execute(
      "ALTER TABLE `creditTransactions` MODIFY COLUMN `reason` ENUM('purchase','consume','consumed','expire','refund','refunded','reserved') NOT NULL"
    ).catch(() => {});
    console.log("[Migration] creditTransactions reason enum expanded");

    // Attendance tracking columns — needed to detect professional no-shows
    await db.execute(
      "ALTER TABLE `appointments` ADD COLUMN `userJoinedAt` DATETIME NULL"
    ).catch(() => {});
    await db.execute(
      "ALTER TABLE `appointments` ADD COLUMN `professionalJoinedAt` DATETIME NULL"
    ).catch(() => {});
    console.log("[Migration] appointments attendance columns ready");

    // Admin scope — permite designar colaboradoras con panel completo pero sin
    // acceso a planes/precios ni a la gestión de roles.
    await db.execute(
      "ALTER TABLE `users` ADD COLUMN `adminScope` ENUM('full','no_finance') NOT NULL DEFAULT 'full'"
    ).catch(() => {});
    console.log("[Migration] users.adminScope ready");

    // Enlaces de videollamada con token de identidad, uno por rol
    await db.execute(
      "ALTER TABLE `appointments` ADD COLUMN `videoCallUrlUser` TEXT NULL"
    ).catch(() => {});
    await db.execute(
      "ALTER TABLE `appointments` ADD COLUMN `videoCallUrlProfessional` TEXT NULL"
    ).catch(() => {});
    console.log("[Migration] appointments per-role video links ready");

    // Presencia real en la sala (webhooks de Daily + reconciliación)
    await db.execute([
      "CREATE TABLE IF NOT EXISTS `callPresence` (",
      "  `id` int AUTO_INCREMENT NOT NULL,",
      "  `appointmentId` int NOT NULL,",
      "  `roomName` varchar(255) NOT NULL,",
      "  `role` enum('user','professional','unknown') NOT NULL,",
      "  `participantId` varchar(128),",
      "  `sessionId` varchar(128) NOT NULL,",
      "  `joinedAt` datetime NOT NULL,",
      "  `leftAt` datetime,",
      "  `source` enum('webhook','reconciliation') NOT NULL DEFAULT 'webhook',",
      "  `createdAt` timestamp NOT NULL DEFAULT (now()),",
      "  CONSTRAINT `callPresence_id` PRIMARY KEY(`id`),",
      "  CONSTRAINT `callPresence_sessionId_unique` UNIQUE(`sessionId`)",
      ");",
    ].join("\n")).catch(() => {});
    await db.execute(
      "CREATE INDEX IF NOT EXISTS `callPresence_appointmentId_idx` ON `callPresence` (`appointmentId`)"
    ).catch(() => {});
    console.log("[Migration] callPresence table ready");

    // Ubicación del profesional (país ISO-2 + estado/provincia)
    await db.execute(
      "ALTER TABLE `professionals` ADD COLUMN `country` VARCHAR(2) NULL"
    ).catch(() => {});
    await db.execute(
      "ALTER TABLE `professionals` ADD COLUMN `state` VARCHAR(120) NULL"
    ).catch(() => {});
    console.log("[Migration] professionals location columns ready");

    // ── Registro de asesor ampliado ──────────────────────────────────────────
    for (const ddl of [
      "ALTER TABLE `professionals` ADD COLUMN `city` VARCHAR(120) NULL",
      "ALTER TABLE `professionals` ADD COLUMN `practiceStatus` ENUM('active','past','not_yet') NULL",
      "ALTER TABLE `professionals` ADD COLUMN `hasAdvisoryExperience` BOOLEAN NULL",
      "ALTER TABLE `professionals` ADD COLUMN `advisoryExperienceDetail` LONGTEXT NULL",
      "ALTER TABLE `professionals` ADD COLUMN `sessionModality` ENUM('online','in_person','both') NULL",
      "ALTER TABLE `professionals` ADD COLUMN `inPersonArea` VARCHAR(255) NULL",
      "ALTER TABLE `professionals` ADD COLUMN `motivation` LONGTEXT NULL",
      "ALTER TABLE `professionals` ADD COLUMN `personalPurpose` LONGTEXT NULL",
      "ALTER TABLE `professionals` ADD COLUMN `personalGoals` LONGTEXT NULL",
      "ALTER TABLE `professionals` ADD COLUMN `platformObjectives` LONGTEXT NULL",
      "ALTER TABLE `professionals` ADD COLUMN `acceptedTermsAt` TIMESTAMP NULL",
    ]) {
      await db.execute(ddl).catch(() => {});
    }
    console.log("[Migration] professionals registration columns ready");

    // Bloque opcional de creencias (consentido, privado, no público)
    for (const ddl of [
      "ALTER TABLE `professionals` ADD COLUMN `beliefsConsentAt` TIMESTAMP NULL",
      "ALTER TABLE `professionals` ADD COLUMN `religion` VARCHAR(60) NULL",
      "ALTER TABLE `professionals` ADD COLUMN `readsBible` VARCHAR(30) NULL",
      "ALTER TABLE `professionals` ADD COLUMN `bibleVersion` VARCHAR(120) NULL",
      "ALTER TABLE `professionals` ADD COLUMN `church` VARCHAR(255) NULL",
      "ALTER TABLE `professionals` ADD COLUMN `churchStatus` VARCHAR(20) NULL",
    ]) {
      await db.execute(ddl).catch(() => {});
    }
    console.log("[Migration] professionals beliefs columns ready");

    // ── Atención presencial ─────────────────────────────────────────────────
    // Un consultorio por asesor, con su propia revisión: un asesor ya
    // aprobado para online puede agregar consultorio después, y las citas
    // presenciales solo se ofrecen cuando el consultorio está aprobado.
    await db.execute(
      "CREATE TABLE IF NOT EXISTS `professionalClinics` (" +
      "`id` INT AUTO_INCREMENT PRIMARY KEY," +
      "`professionalId` INT NOT NULL UNIQUE," +
      "`name` VARCHAR(255) NULL," +
      "`address` TEXT NOT NULL," +
      "`city` VARCHAR(120) NULL," +
      "`state` VARCHAR(120) NULL," +
      "`country` VARCHAR(2) NULL," +
      "`photos` LONGTEXT NULL," +
      "`addressProofUrl` TEXT NULL," +
      "`sanitaryLicenseUrl` TEXT NULL," +
      "`noLicenseRequired` BOOLEAN NOT NULL DEFAULT FALSE," +
      "`mapsUrl` TEXT NULL," +
      "`status` ENUM('pending','approved','rejected') NOT NULL DEFAULT 'pending'," +
      "`rejectionReason` TEXT NULL," +
      "`reviewedAt` TIMESTAMP NULL," +
      "`createdAt` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP," +
      "`updatedAt` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP" +
      ")"
    ).catch((e: any) => console.error("[Migration] professionalClinics:", e?.message));

    for (const ddl of [
      // Cada bloque de horario dice en qué modalidad se atiende. Los bloques
      // que ya existían quedan como online, que es como funcionaban.
      "ALTER TABLE `professionalAvailability` ADD COLUMN `modality` ENUM('online','in_person','both') NOT NULL DEFAULT 'online'",
      // La cita guarda su modalidad, el código de llegada para presencial y
      // una copia de la dirección (si el asesor la cambia después, la cita
      // conserva a dónde se acordó ir).
      "ALTER TABLE `appointments` ADD COLUMN `modality` ENUM('online','in_person') NOT NULL DEFAULT 'online'",
      "ALTER TABLE `appointments` ADD COLUMN `checkinCode` VARCHAR(6) NULL",
      "ALTER TABLE `appointments` ADD COLUMN `checkedInAt` DATETIME NULL",
      "ALTER TABLE `appointments` ADD COLUMN `clinicAddress` TEXT NULL",
      "ALTER TABLE `appointments` ADD COLUMN `clinicMapsUrl` TEXT NULL",
    ]) {
      await db.execute(ddl).catch(() => {});
    }
    console.log("[Migration] in-person (clinics, modality, check-in) ready");

    // Sanitize any source values not in the new enum before modifying the column
    await db.execute(
      "UPDATE `creditBatches` SET `source` = 'purchase' WHERE `source` NOT IN ('purchase','plan','plan_basic','plan_pro','individual_basic','individual_premium','admin_grant','test_20','bonus','referral','refund')"
    ).catch(() => {});

    // Expand creditBatches source enum to include admin_grant
    await db.execute(
      "ALTER TABLE `creditBatches` MODIFY COLUMN `source` ENUM('purchase','plan','plan_basic','plan_pro','individual_basic','individual_premium','admin_grant','test_20','bonus','referral','refund') NOT NULL DEFAULT 'purchase'"
    ).catch(() => {});
    console.log("[Migration] creditBatches source enum expanded");

    // Add userId indexes for wallet query performance
    await db.execute(
      "CREATE INDEX IF NOT EXISTS `creditBatches_userId_idx` ON `creditBatches` (`userId`)"
    ).catch(() => {});
    await db.execute(
      "CREATE INDEX IF NOT EXISTS `creditTransactions_userId_idx` ON `creditTransactions` (`userId`)"
    ).catch(() => {});
    console.log("[Migration] creditBatches + creditTransactions userId indexes ready");

    // ── One-time fix: reset reservedAmount where it exceeds remaining (invalid state)
    await new Promise<void>((resolve) => {
      client.execute(
        "UPDATE creditBatches SET reservedAmount = 0 WHERE userId = 1 AND reservedAmount > remaining",
        [],
        (err: any) => {
          if (err) console.error("[Migration] reset invalid reservedAmount userId=1:", err?.message);
          else console.log("[Migration] invalid reservedAmount fixed for userId=1");
          resolve();
        }
      );
    });

    // ── One-time grant: add 2000 credits (60 days) to userId=1 if no active admin_grant exists ──
    await new Promise<void>((resolve) => {
      client.execute(
        `INSERT INTO creditBatches (userId, amount, remaining, reservedAmount, source, expiresAt, createdAt, updatedAt)
         SELECT 1, 2000, 2000, 0, 'admin_grant', DATE_ADD(NOW(), INTERVAL 60 DAY), NOW(), NOW()
         WHERE NOT EXISTS (
           SELECT 1 FROM creditBatches WHERE userId = 1 AND source = 'admin_grant'
         )`,
        [],
        (err: any, result: any) => {
          if (err) console.error("[Migration] admin grant insert:", err?.message);
          else if (result?.affectedRows > 0) console.log("[Migration] 2000 admin credits (60d) granted to userId=1");
          else console.log("[Migration] userId=1 already has an active admin_grant batch, skipping");
          resolve();
        }
      );
    });

    // Ensure discountCodes table exists
    await db.execute(`
      CREATE TABLE IF NOT EXISTS \`discountCodes\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`code\` VARCHAR(50) NOT NULL UNIQUE,
        \`type\` ENUM('percentage', 'fixed') NOT NULL,
        \`value\` DECIMAL(10,2) NOT NULL,
        \`maxUses\` INT NULL DEFAULT NULL,
        \`usedCount\` INT NOT NULL DEFAULT 0,
        \`expiresAt\` TIMESTAMP NULL DEFAULT NULL,
        \`isActive\` TINYINT(1) NOT NULL DEFAULT 1,
        \`createdAt\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP
      )
    `).catch(() => {});
    console.log("[Migration] discountCodes table ready");

    // Ensure appointments.pricingType column exists
    await new Promise<void>((resolve) => {
      client.execute(
        `SELECT COUNT(*) as cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'appointments' AND COLUMN_NAME = 'pricingType'`,
        [],
        (err: any, results: any) => {
          const cnt = Number(Array.isArray(results) ? results[0]?.cnt : results?.cnt);
          if (cnt > 0) { resolve(); return; }
          client.execute(
            `ALTER TABLE appointments ADD COLUMN \`pricingType\` ENUM('individual', 'member') NOT NULL DEFAULT 'individual'`,
            [],
            (err2: any) => {
              if (err2) console.warn("[Migration] appointments.pricingType:", err2?.message);
              else console.log("[Migration] appointments.pricingType column added");
              resolve();
            }
          );
        }
      );
    });

    // (Se quitó otro 'ajuste de una sola vez' que corría en cada arranque:
    // ponía en cero TODO lo apartado de un lote si alguna de sus citas estaba
    // cancelada, liberando también los créditos de citas vigentes.)

    // Ensure prepaidCards table exists
    await db.execute(`
      CREATE TABLE IF NOT EXISTS \`prepaidCards\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`code\` VARCHAR(20) NOT NULL UNIQUE,
        \`productType\` VARCHAR(64) NOT NULL,
        \`credits\` INT NOT NULL,
        \`amount\` DECIMAL(10,2) NOT NULL,
        \`isUsed\` TINYINT(1) DEFAULT 0,
        \`usedByUserId\` INT NULL,
        \`usedAt\` TIMESTAMP NULL,
        \`createdAt\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `).catch(() => {});
    console.log("[Migration] prepaidCards table ready");

    // Create emailOtps table for email-based OTP authentication
    await db.execute(`
      CREATE TABLE IF NOT EXISTS \`emailOtps\` (
        \`id\`        INT AUTO_INCREMENT PRIMARY KEY,
        \`email\`     VARCHAR(255) NOT NULL,
        \`code\`      VARCHAR(6)   NOT NULL,
        \`firstName\` VARCHAR(100),
        \`lastName\`  VARCHAR(100),
        \`expiresAt\` DATETIME     NOT NULL,
        \`used\`      BOOLEAN      DEFAULT FALSE,
        \`createdAt\` DATETIME     DEFAULT NOW(),
        INDEX \`idx_email_otp\` (\`email\`)
      )
    `).catch(() => {});
    console.log("[Migration] emailOtps table ready");

    // ── Reglas de asistencia, cargos y reintegros (cambios dic-2026) ──────────
    // Resultado de asistencia por cita: quién entró y qué se decidió.
    await db.execute("ALTER TABLE `appointments` ADD COLUMN `attendanceOutcome` VARCHAR(24) NULL").catch(() => {});
    await db.execute("ALTER TABLE `appointments` ADD COLUMN `attendanceDecidedAt` DATETIME NULL").catch(() => {});
    await db.execute("ALTER TABLE `appointments` ADD COLUMN `attendanceNote` VARCHAR(255) NULL").catch(() => {});
    // Cargos al asesor: cuánto se cobró ya y cuánto queda pendiente.
    await db.execute("ALTER TABLE `professionalPenalties` MODIFY COLUMN `penaltyType` VARCHAR(32) NOT NULL").catch(() => {});
    await db
      .execute("ALTER TABLE `professionalPenalties` ADD COLUMN `collectedAmount` INT NOT NULL DEFAULT 0")
      .then(async () => {
        // Los cargos anteriores ya se descontaron al crearse: se marcan como
        // cobrados para que el cobro de pendientes no los vuelva a descontar.
        await db.execute(
          "UPDATE `professionalPenalties` SET `collectedAmount` = `amount`, `status` = 'collected' WHERE `status` = 'pending'"
        );
      })
      .catch(() => {});
    // Lotes de reintegro (vencen a los 15 días) y cargo por cancelación tardía.
    await db.execute(
      "ALTER TABLE `creditBatches` MODIFY COLUMN `source` ENUM('purchase','plan','plan_basic','plan_pro','individual_basic','individual_premium','admin_grant','test_20','bonus','referral','refund') NOT NULL DEFAULT 'purchase'"
    ).catch(() => {});
    // Historial de correos: cualquier tipo de correo, ligado a la cita y al usuario.
    await db.execute("ALTER TABLE `emailLogs` MODIFY COLUMN `emailType` VARCHAR(64) NOT NULL DEFAULT 'general'").catch(() => {});
    await db.execute("CREATE INDEX `emailLogs_appointmentId_idx` ON `emailLogs` (`appointmentId`)").catch(() => {});
    // Registro: fecha de nacimiento (mayoría de edad) y aceptación de términos.
    await db.execute("ALTER TABLE `users` ADD COLUMN `birthDate` DATE NULL").catch(() => {});
    await db.execute("ALTER TABLE `users` ADD COLUMN `acceptedTermsAt` TIMESTAMP NULL").catch(() => {});
    await db.execute("ALTER TABLE `emailOtps` ADD COLUMN `birthDate` DATE NULL").catch(() => {});
    await db.execute("ALTER TABLE `emailOtps` ADD COLUMN `acceptedTerms` BOOLEAN NOT NULL DEFAULT FALSE").catch(() => {});
    // Membresía: aviso 5 días antes de que termine (uno por compra).
    await db.execute("ALTER TABLE `creditBatches` ADD COLUMN `expiryNoticeSentAt` DATETIME NULL").catch(() => {});
    // Cuentas creadas con correo + contraseña sin comprobar el correo (alta de
    // asesores). Se limpia la primera vez que el dueño del correo entra con
    // código o con Google.
    await db.execute("ALTER TABLE `users` ADD COLUMN `emailUnverified` TINYINT(1) NOT NULL DEFAULT 0").catch(() => {});
    // Segundos (epoch). Toda sesión emitida antes de este momento queda anulada.
    await db.execute("ALTER TABLE `users` ADD COLUMN `sessionsValidAfter` BIGINT NULL").catch(() => {});
    await ensureSecurityEventsTable().catch((e: any) => console.warn("[Migration] securityEvents:", e?.message));
    await ensurePrivateFilesTable().catch((e: any) => console.warn("[Migration] privateFiles:", e?.message));
    // Los documentos que ya estaban con URL pública se pasan a privado en
    // segundo plano, sin frenar el arranque. No borra los originales.
    setTimeout(() => {
      migrateLegacyDocuments()
        .catch((e: any) => console.warn("[Documentos] migración:", e?.message))
        .then(() => relocatePrivateFiles())
        .catch((e: any) => console.warn("[Documentos] traslado:", e?.message));
    }, 15_000);
    // Membresía cancelada por la persona: conserva sus créditos, deja el precio de miembro.
    await db.execute("ALTER TABLE `creditBatches` ADD COLUMN `membershipCanceledAt` DATETIME NULL").catch(() => {});
    // Reseñas que el sistema escribía solo (5 estrellas) al cerrar una cita
    // sin calificar. No las escribió nadie: se quitan y se recalculan los
    // promedios con las reseñas reales. Si ya no queda ninguna, no hace nada.
    await db
      .execute("DELETE FROM `reviews` WHERE `comment` = 'Completada automáticamente' AND `isVerified` = 0")
      .then(() =>
        db.execute(
          `UPDATE \`professionals\` p
              SET p.averageRating = COALESCE((SELECT AVG(r.rating) FROM \`reviews\` r WHERE r.professionalId = p.id), 0),
                  p.totalReviews  = (SELECT COUNT(*) FROM \`reviews\` r WHERE r.professionalId = p.id)`
        )
      )
      .catch((e: any) => console.warn("[Migration] limpieza de reseñas automáticas:", e?.message));
    console.log("[Migration] reglas de asistencia, cargos y reintegros listas");

    // Add reminder15sent column to appointments (tracks 15-min reminder emails)
    try {
      const [r15Rows] = await db.execute(
        `SELECT COUNT(*) as cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'appointments' AND COLUMN_NAME = 'reminder15sent'`
      ) as any;
      const r15Exists = Array.isArray(r15Rows) ? Number(r15Rows[0]?.cnt) > 0 : Number(r15Rows?.cnt) > 0;
      if (!r15Exists) {
        await db.execute("ALTER TABLE `appointments` ADD COLUMN `reminder15sent` BOOLEAN NOT NULL DEFAULT FALSE");
        console.log("[Migration] appointments.reminder15sent column added");
      } else {
        console.log("[Migration] appointments.reminder15sent column already exists");
      }
    } catch (e: any) {
      console.warn("[Migration] Could not add reminder15sent column:", e?.message);
    }

    // Cancellation columns — one by one to avoid multi-column IF NOT EXISTS issues
    const cancelCols = [
      { name: "canceledAt",          def: "DATETIME NULL" },
      { name: "canceledBy",          def: "VARCHAR(50) NULL" },
      { name: "cancellationReason",  def: "TEXT NULL" },
      { name: "penaltyAmount",       def: "DECIMAL(10,2) NULL DEFAULT 0" },
      { name: "penaltyType",         def: "VARCHAR(50) NULL DEFAULT 'none'" },
    ];
    for (const col of cancelCols) {
      await new Promise<void>((resolve) => {
        client.execute(
          `SELECT COUNT(*) as cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'appointments' AND COLUMN_NAME = ?`,
          [col.name],
          (err: any, results: any) => {
            const cnt = Number(Array.isArray(results) ? results[0]?.cnt : results?.cnt);
            if (cnt > 0) { resolve(); return; }
            client.execute(
              `ALTER TABLE appointments ADD COLUMN \`${col.name}\` ${col.def}`,
              [],
              (err2: any) => {
                if (err2) console.warn(`[Migration] appointments.${col.name}:`, err2?.message);
                else console.log(`[Migration] appointments.${col.name} added`);
                resolve();
              }
            );
          }
        );
      });
    }

    // Add timezoneOffset column to appointments (client's tz offset in minutes at booking time, e.g. -300 for Colombia, -360 for México)
    try {
      const [tzRows] = await db.execute(
        `SELECT COUNT(*) as cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'appointments' AND COLUMN_NAME = 'timezoneOffset'`
      ) as any;
      const tzExists = Array.isArray(tzRows) ? Number(tzRows[0]?.cnt) > 0 : Number(tzRows?.cnt) > 0;
      if (!tzExists) {
        await db.execute("ALTER TABLE `appointments` ADD COLUMN `timezoneOffset` INT NULL DEFAULT NULL");
        console.log("[Migration] appointments.timezoneOffset column added");
      } else {
        console.log("[Migration] appointments.timezoneOffset column already exists");
      }
    } catch (e: any) {
      console.warn("[Migration] Could not add timezoneOffset column:", e?.message);
    }

    // Reset subscription plans to correct values
    try {
      await new Promise<void>((resolve) => {
        client.execute("DELETE FROM subscriptionPlans", [], (err: any) => {
          if (err) console.warn("[Migration] delete plans:", err?.message);
          resolve();
        });
      });
      // Ensure billingPeriod enum supports 'once'
      await new Promise<void>((resolve) => {
        client.execute(
          "ALTER TABLE `subscriptionPlans` MODIFY COLUMN `billingPeriod` ENUM('monthly','yearly','once') NOT NULL",
          [],
          (err: any) => { if (err) console.warn("[Migration] billingPeriod enum:", err?.message); resolve(); }
        );
      });
      const plans = [
        { name: "Plan Básico",    price: 980,  billingPeriod: "monthly", maxAppointmentsPerMonth: 4, maxMinutesPerAppointment: 60, sortOrder: 1 },
        { name: "Plan Pro",       price: 2500, billingPeriod: "monthly", maxAppointmentsPerMonth: 6, maxMinutesPerAppointment: 60, sortOrder: 2 },
        { name: "Sesión Básica",  price: 350,  billingPeriod: "once",    maxAppointmentsPerMonth: 1, maxMinutesPerAppointment: 60, sortOrder: 3 },
        { name: "Sesión Premium", price: 1500, billingPeriod: "once",    maxAppointmentsPerMonth: 1, maxMinutesPerAppointment: 60, sortOrder: 4 },
      ];
      for (const plan of plans) {
        await new Promise<void>((resolve) => {
          client.execute(
            `INSERT INTO subscriptionPlans (name, price, billingPeriod, maxAppointmentsPerMonth, maxMinutesPerAppointment, sortOrder, stripePriceId, isActive, createdAt, updatedAt) VALUES (?, ?, ?, ?, ?, ?, '', 1, NOW(), NOW())`,
            [plan.name, plan.price, plan.billingPeriod, plan.maxAppointmentsPerMonth, plan.maxMinutesPerAppointment, plan.sortOrder],
            (err: any) => { if (err) console.warn("[Migration] plan insert:", err?.message); resolve(); }
          );
        });
      }
      console.log("[Migration] subscription plans reset to correct values");
    } catch (e: any) {
      console.warn("[Migration] reset plans:", e?.message);
    }

    // (Se quitó el recálculo fijo del saldo de una cuenta concreta: corría en
    // cada arranque y deshacía cualquier cargo descontado a ese asesor.)

    // Ensure siteConfig table exists
    await db.execute(`
      CREATE TABLE IF NOT EXISTS \`siteConfig\` (
        \`key\` VARCHAR(100) NOT NULL,
        \`value\` TEXT,
        \`updatedAt\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
        PRIMARY KEY (\`key\`)
      )
    `).catch(() => {});
    console.log("[Migration] siteConfig table ready");
    await loadStorageSwitch().catch((e: any) => console.warn("[Almacenamiento] interruptor:", e?.message));

    // Ensure eventBanners table exists
    await db.execute(`
      CREATE TABLE IF NOT EXISTS \`eventBanners\` (
        \`id\` INT AUTO_INCREMENT PRIMARY KEY,
        \`imageUrl\` VARCHAR(500) NOT NULL,
        \`title\` VARCHAR(200) NULL,
        \`linkUrl\` VARCHAR(500) NULL,
        \`position\` INT DEFAULT 0,
        \`isActive\` TINYINT(1) DEFAULT 1,
        \`createdAt\` TIMESTAMP DEFAULT CURRENT_TIMESTAMP
      )
    `).catch(() => {});
    console.log("[Migration] eventBanners table ready");

    // Cada lote comprado guarda la sesión de Stripe que lo pagó: es la llave
    // para no acreditar dos veces el mismo pago (ni dejar de acreditar una
    // segunda compra del mismo paquete).
    for (const [ddl, etiqueta] of [
      ["ALTER TABLE creditBatches ADD COLUMN stripeSessionId VARCHAR(255) NULL", "creditBatches.stripeSessionId"],
      ["ALTER TABLE creditBatches ADD UNIQUE KEY creditBatches_stripeSessionId_unique (stripeSessionId)", "creditBatches stripeSessionId unique"],
    ] as const) {
      await new Promise<void>((resolve) => {
        client.execute(ddl, [], (err: any) => {
          if (err) console.log(`[Migration] ${etiqueta}:`, err?.message);
          else console.log(`[Migration] ${etiqueta} ready`);
          resolve();
        });
      });
    }

    // Evitar la doble reserva sin bloquear los horarios cancelados.
    //
    // El índice anterior (professionalId, appointmentDate) contaba también las
    // citas canceladas, así que un horario cancelado aparecía libre pero no se
    // podía volver a apartar ("Duplicate entry"). Ahora el índice incluye
    // slotLiberado: 0 en las citas que ocupan el horario y el id de la propia
    // fila cuando se cancela y alguien vuelve a apartar ese horario.
    //
    // Antes también se borraban en cada arranque las filas con mismo asesor,
    // fecha y estado. Con el índice nuevo pueden convivir varias cancelaciones
    // del mismo horario, y ese borrado se llevaría su historial: se quita.
    for (const [ddl, etiqueta] of [
      ["ALTER TABLE appointments ADD COLUMN slotLiberado INT NOT NULL DEFAULT 0", "slotLiberado column"],
      ["UPDATE appointments SET slotLiberado = id WHERE status = 'canceled' AND slotLiberado = 0", "canceled slots released"],
      ["ALTER TABLE appointments ADD UNIQUE KEY unique_active_professional_slot (professionalId, appointmentDate, slotLiberado)", "unique_active_professional_slot"],
      ["ALTER TABLE appointments DROP INDEX unique_professional_slot", "old unique_professional_slot dropped"],
    ] as const) {
      await new Promise<void>((resolve) => {
        client.execute(ddl, [], (err: any) => {
          if (err) console.log(`[Migration] ${etiqueta}:`, err?.message);
          else console.log(`[Migration] ${etiqueta} ready`);
          resolve();
        });
      });
    }

    // Ensure users.password column exists (email+password auth for professionals)
    try {
      const [pwdCols] = await db.execute(
        "SELECT COUNT(*) as cnt FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users' AND COLUMN_NAME = 'password'"
      ) as any;
      const pwdExists = Array.isArray(pwdCols) ? Number(pwdCols[0]?.cnt) > 0 : Number(pwdCols?.cnt) > 0;
      if (!pwdExists) {
        await db.execute("ALTER TABLE `users` ADD COLUMN `password` VARCHAR(255) NULL DEFAULT NULL");
        console.log("[Migration] users.password column added");
      } else {
        console.log("[Migration] users.password column already exists");
      }
    } catch (e: any) {
      console.warn("[Migration] Could not add users.password column:", e?.message);
    }

    // Seed initial event banners if table is empty
    await new Promise<void>((resolve) => {
      client.execute(
        `INSERT INTO eventBanners (imageUrl, title, position, isActive)
         SELECT * FROM (
           SELECT '/media/imagenes%20carrusel/Eventos-1.webp' AS imageUrl,
                  'Eventos' AS title, 0 AS position, 1 AS isActive
           UNION ALL
           SELECT '/media/imagenes%20carrusel/Interfaz-Inteira.webp',
                  'Interfaz Inteira', 1, 1
         ) AS tmp
         WHERE NOT EXISTS (SELECT 1 FROM eventBanners LIMIT 1)`,
        [],
        (err: any, result: any) => {
          if (err) console.warn("[Migration] eventBanners seed:", err?.message);
          else if (result?.affectedRows > 0) console.log("[Migration] eventBanners seeded with 2 initial banners");
          else console.log("[Migration] eventBanners already has data, skipping seed");
          resolve();
        }
      );
    });

  } catch (err) {
    console.error("[Migration] Startup migration failed:", err);
  }
}

async function startServer() {
  // Sin modo depuración en producción: los registros informativos (console.log)
  // se apagan y quedan solo avisos y errores. DEBUG_LOGS=1 los vuelve a mostrar
  // si hace falta investigar algo.
  if (process.env.NODE_ENV === "production" && process.env.DEBUG_LOGS !== "1") {
    const nada = () => {};
    console.log = nada;
    console.info = nada;
    console.debug = nada;
  }
   const app = express();
  const server = createServer(app);
  // ── Protecciones HTTP: van antes de cualquier ruta, también las de pagos ──
  applyHttpProtections(app); // HTTPS obligatorio y cabeceras de seguridad
  applyRateLimits(app);      // límites de peticiones por conexión
  app.use(csrfGuard);        // solo se aceptan cambios desde el propio sitio
  checkEnvironment();        // avisa en los registros de variables mal puestas

  // ⚠️ Stripe webhook MUST be registered BEFORE express.json() so it receives the raw body
  // needed for signature verification. express.json() would parse it and break the HMAC check.
  registerStripeRoutes(app);
  // El webhook de Daily también necesita el cuerpo crudo para verificar el HMAC
  const { registerDailyWebhook } = await import("../dailyWebhook");
  registerDailyWebhook(app);

  // Imágenes y videos del sitio (solo administradores) pueden pesar hasta
  // 50 MB. Se comprueba la sesión ANTES de leer el cuerpo, para que nadie sin
  // permiso pueda mandar peticiones enormes a esta ruta.
  app.use("/api/upload/site-asset", async (req, res, next) => {
    let user: any = null;
    try { user = await sdk.authenticateRequest(req); } catch { user = null; }
    if (!user || user.role !== "admin") {
      logSecurityEvent("admin_forbidden", { req, userId: user?.id ?? null, detail: "subida de archivos del sitio" });
      return res.status(403).json({ error: "Forbidden" });
    }
    return express.json({ limit: "70mb" })(req, res, next);
  });

  // Los archivos viajan en base64 dentro del JSON (10 MB de archivo ≈ 14 MB
  // de texto). 50 MB en todas las rutas era una invitación a saturar la
  // memoria del servidor con peticiones gigantes.
  app.use(express.json({ limit: "16mb" }));
  app.use(express.urlencoded({ limit: "1mb", extended: true }));

  // Run startup migrations
  await runStartupMigrations();
  // OAuth callback under /api/oauth/callback
  registerOAuthRoutes(app);
  // Email OTP auth routes: /api/auth/email/request-otp, /api/auth/email/verify-otp
  app.use("/api/auth/email", emailAuthRouter);

  registerPrivateFileRoutes(app);

  // Imágenes fijas del sitio: /media/<ruta> lleva al archivo en el
  // almacenamiento en uso. Solo rutas de archivo simples; nada de saltos de
  // carpeta ni direcciones completas.
  app.get("/media/*", (req, res) => {
    const key = String((req.params as any)[0] ?? "");
    if (!key || key.length > 300 || key.includes("..") || key.startsWith("/") || /[\\\u0000-\u001f]/.test(key) || key.startsWith("private/")) {
      return res.status(404).end();
    }
    const destino = publicMediaUrl(key);
    if (!destino) return res.status(404).end();
    res.setHeader("Cache-Control", "public, max-age=3600");
    return res.redirect(302, destino);
  });

  // ─── File upload: professional profile photo / documents ────────────────────
  app.post("/api/upload/professional-photo", async (req, res) => {
    try {
      let user = null;
      try { user = await sdk.authenticateRequest(req); } catch { user = null; }

      // Anonymous uploads (new specialist registration) — rate-limit strictly
      if (!user) {
        // req.ip ya respeta al proxy de confianza; la cabecera cruda la
        // puede inventar quien llama y así saltarse el límite.
        const ip = String(req.ip ?? "unknown");
        const now = Date.now();
        const limit = anonUploadLimit.get(ip);
        if (limit && now < limit.resetAt && limit.count >= ANON_UPLOAD_MAX_PER_HOUR) {
          const minutos = Math.ceil((limit.resetAt - now) / 60000);
          return res.status(429).json({
            error: `Demasiadas subidas desde esta conexión. Vuelve a intentarlo en ${minutos} minuto${minutos === 1 ? "" : "s"}.`,
          });
        }
        if (limit && now < limit.resetAt) limit.count++;
        else anonUploadLimit.set(ip, { count: 1, resetAt: now + 3_600_000 });
      }

      const { base64, mimeType, fileName } = req.body as {
        base64: string;
        mimeType: string;
        fileName: string;
      };

      if (!base64 || !mimeType || !fileName) {
        return res.status(400).json({ error: "base64, mimeType and fileName are required" });
      }

      const allowedTypes = ["image/jpeg", "image/png", "image/webp", "application/pdf"];
      if (!allowedTypes.includes(mimeType)) {
        return res.status(400).json({ error: "Only JPEG, PNG, WebP and PDF files are allowed" });
      }

      const buffer = Buffer.from(base64, "base64");
      if (buffer.length > 10 * 1024 * 1024) {
        return res.status(400).json({ error: "File must be under 10 MB" });
      }
      // El tipo lo declara quien sube: se comprueba contra el contenido real
      // para que no se pueda guardar HTML u otro archivo con etiqueta de imagen.
      if (sniffMime(buffer) !== mimeType) {
        logSecurityEvent("upload_rejected", { req, userId: user?.id ?? null, detail: `tipo declarado ${String(mimeType).slice(0, 40)}` });
        return res.status(400).json({ error: "El archivo no corresponde al tipo indicado. Sube una imagen JPG, PNG o WebP, o un PDF." });
      }

      // Documentos de identidad, cédulas y comprobantes: privados. No reciben
      // URL pública; solo los abre quien los subió o un administrador.
      if ((req.body as any).kind === "document") {
        const ref = await savePrivateFile(buffer, mimeType, user?.id ?? null);
        return res.json({ url: ref });
      }

      const ext = mimeType.split("/")[1] ?? "jpg";
      const folder = user ? "professional-photos" : "register-temp";
      // Por aquí suben documentos de identidad y comprobantes de domicilio,
      // y la URL es pública: con solo la hora en el nombre se podía adivinar.
      // El sufijo aleatorio la hace imposible de enumerar.
      const key = `${folder}/${user?.id ?? "anon"}-${Date.now()}-${randomUUID()}.${ext}`;
      const { url } = await storagePut(key, buffer, mimeType);

      return res.json({ url });
    } catch (err: any) {
      // Sin esto, cualquier fallo de almacenamiento llegaba al formulario como
      // "Upload failed" y no habia forma de saber si era configuracion de R2,
      // permisos o un archivo corrupto.
      console.error("[Upload] Error uploading professional photo:", err?.name, err?.message, err);
      const esConfig =
        err?.name === "CredentialsProviderError" ||
        err?.name === "InvalidAccessKeyId" ||
        err?.name === "SignatureDoesNotMatch" ||
        err?.$metadata?.httpStatusCode === 403;
      return res.status(500).json({
        error: esConfig
          ? "El almacenamiento de archivos no está disponible. Avisa al equipo de inteira."
          : "No se pudo guardar el archivo. Inténtalo de nuevo en unos minutos.",
      });
    }
  });
  // ─── File upload: site assets (admin only — video thumbnails, hero banners) ──
  app.post("/api/upload/site-asset", async (req, res) => {
    try {
      let user = null;
      try { user = await sdk.authenticateRequest(req); } catch { user = null; }
      if (!user || (user as any).role !== "admin") {
        return res.status(403).json({ error: "Forbidden" });
      }

      const { base64, mimeType, fileName } = req.body as {
        base64: string;
        mimeType: string;
        fileName: string;
      };

      if (!base64 || !mimeType || !fileName) {
        return res.status(400).json({ error: "base64, mimeType and fileName are required" });
      }

      const allowedTypes = ["image/jpeg", "image/png", "image/webp", "video/mp4", "video/webm"];
      if (!allowedTypes.includes(mimeType)) {
        return res.status(400).json({ error: "Only JPEG, PNG, WebP, MP4 and WebM files are allowed" });
      }

      const buffer = Buffer.from(base64, "base64");
      if (buffer.length > 50 * 1024 * 1024) {
        return res.status(400).json({ error: "File must be under 50 MB" });
      }
      // El tipo se comprueba contra el contenido real, y la extensión sale del
      // tipo (antes se tomaba del nombre que mandaba el navegador).
      const cab = buffer.subarray(0, 12);
      const real =
        sniffMime(buffer) ??
        (cab.subarray(4, 8).toString("latin1") === "ftyp" ? "video/mp4"
          : cab[0] === 0x1a && cab[1] === 0x45 && cab[2] === 0xdf && cab[3] === 0xa3 ? "video/webm"
          : null);
      if (real !== mimeType) {
        logSecurityEvent("upload_rejected", { req, userId: (user as any)?.id ?? null, detail: `site-asset ${String(mimeType).slice(0, 40)}` });
        return res.status(400).json({ error: "El archivo no corresponde al tipo indicado." });
      }
      const ext = ({ "image/jpeg": "jpg", "image/png": "png", "image/webp": "webp", "video/mp4": "mp4", "video/webm": "webm" } as Record<string, string>)[mimeType] ?? "bin";
      const key = `site-assets/${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`;
      const { url } = await storagePut(key, buffer, mimeType);

      return res.json({ url });
    } catch (err) {
      console.error("[Upload] Error uploading site asset:", err);
      return res.status(500).json({ error: "Upload failed" });
    }
  });

  // tRPC API
  app.use(
    "/api/trpc",
    createExpressMiddleware({
      router: appRouter,
      createContext,
    })
  );
  // Una ruta /api que no existe responde 404, no la página de la app.
  app.all("/api/*", (_req, res) => {
    res.status(404).json({ error: "No encontrado" });
  });
  // development mode uses Vite, production mode uses static files
  if (process.env.NODE_ENV === "development") {
    await setupVite(app, server);
  } else {
    serveStatic(app);
  }

  const preferredPort = parseInt(process.env.PORT || "3000");
  const port = await findAvailablePort(preferredPort);

  if (port !== preferredPort) {
    console.log(`Port ${preferredPort} is busy, using port ${port} instead`);
  }

  server.listen(port, () => {
    console.log(`Server running on http://localhost:${port}/`);
  });
}

startServer().catch(console.error);

// ─── Cron: reintentos de pagos pendientes cada 2 minutos ──────────────────────
setInterval(async () => {
  await retryPendingPayments().catch(err =>
    console.error("[Cron] Error en retryPendingPayments:", err?.message)
  );
}, 2 * 60 * 1000);
// Correr una vez al arrancar (30s para que las migraciones terminen)
setTimeout(() => retryPendingPayments().catch(console.error), 30000);

// ─── Cron: asistencia (plazo de 10 min, cierre y reseñas) cada minuto ─────────
// Cada minuto para que el cierre por no-show ocurra a los 10 minutos y no
// hasta 5 minutos después.
setInterval(() => {
  runAttendanceCron().catch((e: any) => console.error("[Cron] asistencia:", e?.message));
}, 60 * 1000);

// ─── Cron: recordatorio 15 min antes — corre cada 5 minutos ──────────────────
setInterval(async () => {
  try {
    const { getDb } = await import("../db");
    const db = await getDb();
    if (!db) return;
    const client = (db as any).$client;

    const upcoming = await new Promise<any[]>((resolve) => {
      client.execute(
        `SELECT a.id, a.videoCallLink, a.videoCallUrlUser, a.videoCallUrlProfessional, a.appointmentDate, a.timezoneOffset,
                u.email AS userEmail, u.name AS userName,
                pu.name AS professionalName, pu.email AS professionalEmail
         FROM appointments a
         JOIN users u  ON u.id  = a.userId
         JOIN professionals p  ON p.id  = a.professionalId
         JOIN users pu ON pu.id = p.userId
         WHERE a.status = 'scheduled'
           AND a.modality = 'online'
           AND a.reminder15sent = FALSE
           AND a.appointmentDate BETWEEN DATE_ADD(NOW(), INTERVAL 10 MINUTE)
                                     AND DATE_ADD(NOW(), INTERVAL 20 MINUTE)`,
        [],
        (err: any, results: any) => {
          if (err) { console.error("[Cron] reminder15 select error:", err?.message); resolve([]); }
          else resolve(Array.isArray(results) ? results : []);
        }
      );
    });

    if (upcoming.length > 0) {
      const { sendAppointmentReminder15min, sendProfessionalReminder15min } = await import("../email");
      for (const row of upcoming) {
        // Citas viejas creadas antes de este fix no tienen timezoneOffset guardado;
        // -360 (México, el timezone más común de la plataforma) es el fallback razonable.
        const timezoneOffsetMinutes = row.timezoneOffset ?? -360;
        if (row.userEmail) {
          await sendAppointmentReminder15min({
            userEmail: row.userEmail,
            userName: row.userName ?? "Usuario",
            professionalName: row.professionalName ?? "Especialista",
            appointmentDate: new Date(row.appointmentDate),
            videoCallLink: `https://inteira.app/sala/${row.id}`,
            timezoneOffsetMinutes,
          }).catch(() => {});
        }
        if (row.professionalEmail) {
          await sendProfessionalReminder15min({
            professionalEmail: row.professionalEmail,
            professionalName: row.professionalName ?? "Especialista",
            clientName: row.userName ?? "Usuario",
            appointmentDate: new Date(row.appointmentDate),
            videoCallLink: `https://inteira.app/sala/${row.id}`,
            timezoneOffsetMinutes,
          }).catch(() => {});
        }
        await new Promise<void>((resolve) => {
          client.execute(
            "UPDATE appointments SET reminder15sent = TRUE WHERE id = ?",
            [row.id],
            (err: any) => { if (err) console.error("[Cron] reminder15 update error:", err?.message); resolve(); }
          );
        });
        console.log(`[Cron] 15-min reminder sent for appointment ${row.id}`);
      }
    }
  } catch (e: any) {
    console.error("[Cron] reminder15 exception:", e?.message);
  }
}, 5 * 60 * 1000);

// ─── Keepalive: ping TiDB every 4 minutes to keep connection warm ─────────────
setInterval(async () => {
  try {
    const { getDb } = await import("../db");
    const db = await getDb();
    if (!db) return;
    const client = (db as any).$client;
    client.execute("SELECT 1", [], (err: any) => {
      if (err) console.error("[keepalive] ping failed:", err?.message);
    });
  } catch (e) {}
}, 4 * 60 * 1000);

// ─── Cron: aviso de membresía por terminar (5 días antes) — cada hora ─────────
setInterval(() => {
  import("../membershipCron")
    .then((m) => m.runMembershipExpiryNotices())
    .catch((e: any) => console.error("[Cron] aviso de membresía:", e?.message));
}, 60 * 60 * 1000);
setTimeout(() => {
  import("../membershipCron")
    .then((m) => m.runMembershipExpiryNotices())
    .catch((e: any) => console.error("[Cron] aviso de membresía:", e?.message));
}, 90_000);

// ─── Cron: expire timed-out credit batches every hour ─────────────────────────
const ONE_HOUR_MS = 60 * 60 * 1000;
setInterval(async () => {
  try {
    const count = await expireTimedOutBatches();
    if (count > 0) console.log(`[Cron] Expired ${count} credit batch(es).`);
  } catch (err) {
    console.error("[Cron] Error expiring credit batches:", err);
  }
}, ONE_HOUR_MS);
// Run once on startup — delayed 15s so recovery (8s) finishes first
setTimeout(
  () => expireTimedOutBatches().catch((err) =>
    console.error("[Cron] Startup expiry check failed:", err)
  ),
  15000
);
