import crypto from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import type { FileAsset } from "@prisma/client";
import { env } from "../config/env.js";
import { badRequest } from "../lib/errors.js";

const PUBLIC_DIR = "public";
const PRIVATE_DIR = "private";

export interface StoredImage {
  storagePath: string;
  thumbPath: string;
  sizeBytes: number;
}

export interface StoredFile {
  storagePath: string;
  sizeBytes: number;
  mimeType: string;
}

export async function ensureUploadDirectories(): Promise<void> {
  await fs.mkdir(path.join(env.uploadRoot, PUBLIC_DIR), { recursive: true });
  await fs.mkdir(path.join(env.uploadRoot, PRIVATE_DIR), { recursive: true });
}

// Resolves a stored relative path and refuses anything that escapes the upload folder.
export function resolveStoredPath(storagePath: string): string {
  const absolute = path.resolve(env.uploadRoot, storagePath);
  if (!absolute.startsWith(env.uploadRoot + path.sep)) throw badRequest("Invalid file path");
  return absolute;
}

async function writeFile(storagePath: string, data: Buffer): Promise<void> {
  const absolute = resolveStoredPath(storagePath);
  await fs.mkdir(path.dirname(absolute), { recursive: true });
  await fs.writeFile(absolute, data);
}

// The middle size sits next to the large one, named by a rule, so no database column is needed.
export const mediumPathOf = (storagePath: string) => storagePath.replace(/\.webp$/, "-md.webp");

// Three WebP sizes: large for the photo viewer, medium for cards on a phone or a sharp screen, small for thumbnails.
// The large one is kept big and gentle (quality 85) so photos stay crisp; the smaller ones keep pages light on mobile data.
export async function makeSizes(input: Buffer, sizes: { large: number; medium: number; thumb: number } = { large: 1920, medium: 960, thumb: 400 }) {
  const pipeline = () => sharp(input, { limitInputPixels: 60_000_000 }).rotate();
  const resize = (width: number) => pipeline().resize({ width, withoutEnlargement: true });
  const [large, medium, thumb] = await Promise.all([
    resize(sizes.large).webp({ quality: 85, smartSubsample: true }).toBuffer(),
    resize(sizes.medium).webp({ quality: 82, smartSubsample: true }).toBuffer(),
    resize(sizes.thumb).webp({ quality: 78 }).toBuffer(),
  ]);
  return { large, medium, thumb };
}

// Validates the bytes really are an image, then stores a large, a medium and a thumbnail version as WebP.
export async function storeImage(file: Express.Multer.File, folder: string, sizes: { large: number; thumb: number; medium?: number } = { large: 1920, thumb: 400 }): Promise<StoredImage> {
  let made: Awaited<ReturnType<typeof makeSizes>>;
  try {
    made = await makeSizes(file.buffer, { large: sizes.large, medium: sizes.medium ?? Math.min(960, sizes.large), thumb: sizes.thumb });
  } catch {
    throw badRequest(`"${file.originalname}" is not a valid image`);
  }

  const id = crypto.randomUUID();
  const storagePath = `${PUBLIC_DIR}/${folder}/${id}.webp`;
  const thumbPath = `${PUBLIC_DIR}/${folder}/${id}-thumb.webp`;
  await writeFile(storagePath, made.large);
  await writeFile(mediumPathOf(storagePath), made.medium);
  await writeFile(thumbPath, made.thumb);
  return { storagePath, thumbPath, sizeBytes: made.large.length };
}

// Stores a PDF or image in the private folder, which is never served statically.
export async function storePrivateFile(file: Express.Multer.File, folder: string): Promise<StoredFile> {
  const isPdf = file.buffer.subarray(0, 5).toString("latin1") === "%PDF-";
  let extension: string;
  let mimeType: string;

  if (isPdf) {
    extension = "pdf";
    mimeType = "application/pdf";
  } else {
    try {
      const metadata = await sharp(file.buffer, { limitInputPixels: 60_000_000 }).metadata();
      if (metadata.format !== "jpeg" && metadata.format !== "png") throw new Error("unsupported");
      extension = metadata.format === "jpeg" ? "jpg" : "png";
      mimeType = metadata.format === "jpeg" ? "image/jpeg" : "image/png";
    } catch {
      throw badRequest(`"${file.originalname}" is not a valid PDF, JPG or PNG`);
    }
  }

  const storagePath = `${PRIVATE_DIR}/${folder}/${crypto.randomUUID()}.${extension}`;
  await writeFile(storagePath, file.buffer);
  return { storagePath, sizeBytes: file.buffer.length, mimeType };
}

export async function removeStoredFiles(...storagePaths: Array<string | null | undefined>): Promise<void> {
  const wanted = storagePaths.filter((value): value is string => Boolean(value));
  // A photo also has a medium copy next to it.
  const withMedium = [...wanted, ...wanted.filter((value) => /\.webp$/.test(value) && !/-(thumb|md)\.webp$/.test(value)).map(mediumPathOf)];
  await Promise.all(
    withMedium
      .map(async (storagePath) => {
        try {
          await fs.unlink(resolveStoredPath(storagePath));
        } catch {
          // A missing file is not an error when cleaning up.
        }
      })
  );
}

const publicUrl = (storagePath: string) => `/uploads/${storagePath.replace(/^public\//, "")}`;

const mediumKnown = new Set<string>();
// Older photos get their medium copy a little after the server starts, so look before promising one.
function hasMedium(storagePath: string): boolean {
  if (!/\.webp$/.test(storagePath) || /-(thumb|md)\.webp$/.test(storagePath)) return false;
  if (mediumKnown.has(storagePath)) return true;
  const found = existsSync(resolveStoredPath(mediumPathOf(storagePath)));
  if (found) mediumKnown.add(storagePath);
  return found;
}

// Makes the medium copy for photos uploaded before it existed. Safe to run again: it only fills what is missing.
export async function backfillMediumPhotos(): Promise<void> {
  const { prisma } = await import("../lib/prisma.js");
  const rows = await prisma.fileAsset.findMany({ where: { isPrivate: false, storagePath: { endsWith: ".webp" } }, select: { storagePath: true } });
  let made = 0;
  for (const row of rows) {
    if (/-(thumb|md)\.webp$/.test(row.storagePath)) continue;
    const target = resolveStoredPath(mediumPathOf(row.storagePath));
    if (existsSync(target)) continue;
    try {
      const source = await fs.readFile(resolveStoredPath(row.storagePath));
      const medium = await sharp(source, { limitInputPixels: 60_000_000 }).resize({ width: 960, withoutEnlargement: true }).webp({ quality: 82, smartSubsample: true }).toBuffer();
      await fs.writeFile(target, medium);
      made += 1;
    } catch {
      // A missing or unreadable file is skipped.
    }
  }
  if (made > 0) console.log(`[jobs] made a medium copy for ${made} photos`);
}

export function serializeFile(asset: FileAsset) {
  return {
    id: asset.id,
    kind: asset.kind,
    originalName: asset.originalName,
    mimeType: asset.mimeType,
    sizeBytes: asset.sizeBytes,
    isCover: asset.isCover,
    isPrivate: asset.isPrivate,
    url: asset.isPrivate ? null : publicUrl(asset.storagePath),
    thumbUrl: asset.thumbPath && !asset.isPrivate ? publicUrl(asset.thumbPath) : null,
    mediumUrl: !asset.isPrivate && hasMedium(asset.storagePath) ? publicUrl(mediumPathOf(asset.storagePath)) : null,
    downloadUrl: asset.isPrivate ? `/api/files/${asset.id}/download` : null,
    createdAt: asset.createdAt,
  };
}
