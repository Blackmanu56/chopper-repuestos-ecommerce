import "dotenv/config";

import fs from "node:fs/promises";
import path from "node:path";
import { prisma } from "../src/lib/prisma";
import {
  uploadCatalogImage,
  uploadInvoicePdf,
  uploadReceiptImage,
  uploadStoreMediaImage,
  type CatalogFolder,
} from "../src/lib/storage-service";
import { generarComprobantePdfPorPedidoId } from "../src/lib/comprobantePdf";

const root = process.cwd();
const publicDir = path.join(root, "public");
const uploadsDir = path.join(publicDir, "uploads");

type MigrationEntry = {
  localPath: string;
  r2Url: string;
  objectPath?: string;
};

const migrated = new Map<string, MigrationEntry>();

function normalizeLocalReference(value: string): string {
  return value.trim().replace(/^https?:\/\/[^/]+/i, "").replace(/^\/+/, "");
}

async function filesIn(directory: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(directory, { withFileTypes: true });
    const result: string[] = [];
    for (const entry of entries) {
      const fullPath = path.join(directory, entry.name);
      if (entry.isDirectory()) result.push(...(await filesIn(fullPath)));
      else result.push(fullPath);
    }
    return result;
  } catch {
    return [];
  }
}

async function migrateImage(filePath: string, folder: "productos" | "combos" | "branding" | "marcas" | "banners") {
  const relative = path.relative(publicDir, filePath).replaceAll("\\", "/");
  const existing = migrated.get(relative);
  if (existing) return existing;

  const buffer = await fs.readFile(filePath);
  const result =
    folder === "productos" || folder === "combos"
      ? await uploadCatalogImage(buffer, folder as CatalogFolder, path.basename(filePath))
      : await uploadStoreMediaImage(buffer, folder, path.basename(filePath));

  if (!result.success || !result.url) {
    throw new Error(`${relative}: ${result.error || "subida rechazada"}`);
  }

  const entry: MigrationEntry = {
    localPath: relative,
    r2Url: result.url,
    objectPath: result.objectPath,
  };
  migrated.set(relative, entry);
  console.log(`OK imagen ${relative} -> ${result.url}`);
  return entry;
}

async function migrateReceipt(filePath: string) {
  const relative = path.relative(publicDir, filePath).replaceAll("\\", "/");
  const existing = migrated.get(relative);
  if (existing) return existing;

  const buffer = await fs.readFile(filePath);
  const result = await uploadReceiptImage(buffer, path.basename(filePath));
  if (!result.success || !result.internalUrl || !result.objectPath) {
    throw new Error(`${relative}: ${result.error || "subida rechazada"}`);
  }

  const entry: MigrationEntry = {
    localPath: relative,
    r2Url: result.internalUrl,
    objectPath: result.objectPath,
  };
  migrated.set(relative, entry);
  console.log(`OK comprobante ${relative} -> ${result.objectPath}`);
  return entry;
}

function findMigration(value: string | null | undefined): MigrationEntry | undefined {
  if (!value) return undefined;
  const normalized = normalizeLocalReference(value);
  return migrated.get(normalized) || migrated.get(normalized.replace(/^public\//, ""));
}

async function migrateDatabaseReferences() {
  const products = await prisma.producto.findMany({ where: { imagen: { not: null } }, select: { id: true, imagen: true } });
  for (const product of products) {
    const entry = findMigration(product.imagen);
    if (entry && product.imagen !== entry.r2Url) {
      await prisma.producto.update({ where: { id: product.id }, data: { imagen: entry.r2Url } });
    }
  }

  const brands = await prisma.marca.findMany({ where: { imagen: { not: null } }, select: { id: true, imagen: true } });
  for (const brand of brands) {
    const entry = findMigration(brand.imagen);
    if (entry && brand.imagen !== entry.r2Url) {
      await prisma.marca.update({ where: { id: brand.id }, data: { imagen: entry.r2Url } });
    }
  }

  const combos = await prisma.comboEcommerce.findMany({ where: { imagen: { not: null } }, select: { id: true, imagen: true } });
  for (const combo of combos) {
    const entry = findMigration(combo.imagen);
    if (entry && combo.imagen !== entry.r2Url) {
      await prisma.comboEcommerce.update({ where: { id: combo.id }, data: { imagen: entry.r2Url } });
    }
  }

  const logo = await prisma.configuracionEcommerce.findUnique({ where: { clave: "logo_url" } });
  const logoEntry = findMigration(logo?.valor);
  if (logoEntry) {
    await prisma.configuracionEcommerce.update({
      where: { clave: "logo_url" },
      data: { valor: logoEntry.r2Url },
    });
  }

  const banners = await prisma.configuracionEcommerce.findUnique({ where: { clave: "banners_home" } });
  if (banners?.valor) {
    const parsed = JSON.parse(banners.valor) as Array<Record<string, unknown>>;
    let changed = false;
    const updated = parsed.map((banner) => {
      const image = typeof banner.imagenUrl === "string" ? banner.imagenUrl : "";
      const entry = findMigration(image);
      if (!entry) return banner;
      changed = true;
      return { ...banner, imagenUrl: entry.r2Url };
    });
    if (changed) {
      await prisma.configuracionEcommerce.update({
        where: { clave: "banners_home" },
        data: { valor: JSON.stringify(updated) },
      });
    }
  }

  const orders = await prisma.pedidoEcommerce.findMany({
    where: { comprobanteUrl: { not: null } },
    select: { numero: true, comprobanteUrl: true },
  });
  for (const order of orders) {
    const entry = findMigration(order.comprobanteUrl);
    if (entry?.objectPath && order.comprobanteUrl !== entry.objectPath) {
      await prisma.pedidoEcommerce.update({
        where: { numero: order.numero },
        data: { comprobanteUrl: entry.objectPath },
      });
    }
  }

  const invoiceOrders = await prisma.pedidoEcommerce.findMany({
    select: { id: true, numero: true },
    orderBy: { numero: "asc" },
  });
  for (const order of invoiceOrders) {
    const pdf = await generarComprobantePdfPorPedidoId(order.id);
    if (!pdf || pdf.length === 0) {
      console.warn(`AVISO factura ORD-${order.numero}: no se pudo generar el PDF.`);
      continue;
    }
    const result = await uploadInvoicePdf(pdf, order.numero);
    if (!result.success) {
      throw new Error(`ORD-${order.numero}: ${result.error || "no se pudo guardar la factura en R2"}`);
    }
    console.log(`OK factura ORD-${order.numero} -> ${result.objectPath}`);
  }
}

async function main() {
  const rootImages = (await filesIn(uploadsDir)).filter((file) => path.dirname(file) === uploadsDir);
  const productImages = rootImages.filter((file) => /\.(jpe?g|png|webp|svg)$/i.test(file));
  for (const file of productImages) await migrateImage(file, "productos");

  for (const folder of ["combos", "branding", "marcas", "banners"] as const) {
    for (const file of await filesIn(path.join(uploadsDir, folder))) {
      if (/\.(jpe?g|png|webp|svg)$/i.test(file)) await migrateImage(file, folder);
    }
  }

  for (const file of await filesIn(path.join(uploadsDir, "comprobantes"))) {
    if (/\.(jpe?g|png|webp|pdf|svg)$/i.test(file)) await migrateReceipt(file);
  }

  await migrateDatabaseReferences();
  console.log(`Migración completada: ${migrated.size} archivos enviados a Cloudflare R2.`);
}

main()
  .catch((error) => {
    console.error("Migración fallida:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
