import type { Request } from "express";
import { Prisma } from "@prisma/client";
import { prisma } from "../lib/prisma.js";
import { readSessionToken } from "../lib/session.js";

// How often a home is seen. Only counts are kept: how many times it showed in a list ("impressions"), how many times
// its page was opened ("views"), and how many people asked to rent it ("enquiries", taken from the rent requests).
// Nobody's identity is stored.

const IMPRESSION_WINDOW_MS = 5 * 60 * 1000;
const VIEW_WINDOW_MS = 30 * 60 * 1000;
const MAX_REMEMBERED = 20_000;
const BOT = /bot|crawl|spider|slurp|preview|monitor|curl|wget|headless/i;

// The same visitor refreshing the page does not count again straight away. This only lives in memory and is never stored.
const recent = new Map<string, number>();

function worthCounting(request: Request, key: string, windowMs: number): boolean {
  if (BOT.test(request.headers["user-agent"] ?? "")) return false;
  const now = Date.now();
  if (recent.size > MAX_REMEMBERED) recent.clear();
  const seen = recent.get(key);
  if (seen && now - seen < windowMs) return false;
  recent.set(key, now);
  return true;
}

const today = () => {
  const now = new Date();
  return new Date(Date.UTC(now.getFullYear(), now.getMonth(), now.getDate()));
};

function viewerId(request: Request): string | null {
  const token = typeof request.cookies?.token === "string" ? readSessionToken(request.cookies.token) : null;
  return token?.id ?? null;
}

async function bump(rows: Array<{ unitId: string; impressions: number; views: number }>) {
  if (rows.length === 0) return;
  const day = today();
  const values = rows.map((row) => Prisma.sql`(${row.unitId}, ${day}, ${row.impressions}, ${row.views})`);
  await prisma.$executeRaw`INSERT INTO UnitStatDaily (unitId, day, impressions, views) VALUES ${Prisma.join(values)} ON DUPLICATE KEY UPDATE impressions = impressions + VALUES(impressions), views = views + VALUES(views)`;
}

// Never slows or breaks the page: counting is best effort.
export function countImpressions(request: Request, units: Array<{ id: string; ownerId: string }>): void {
  const viewer = viewerId(request);
  const ip = request.ip ?? "";
  const rows = units
    .filter((unit) => unit.ownerId !== viewer && worthCounting(request, `i|${ip}|${unit.id}`, IMPRESSION_WINDOW_MS))
    .map((unit) => ({ unitId: unit.id, impressions: 1, views: 0 }));
  bump(rows).catch((error) => console.error("Could not count impressions:", error));
}

export function countView(request: Request, unit: { id: string; ownerId: string }): void {
  if (unit.ownerId === viewerId(request) || !worthCounting(request, `v|${request.ip ?? ""}|${unit.id}`, VIEW_WINDOW_MS)) return;
  bump([{ unitId: unit.id, impressions: 0, views: 1 }]).catch((error) => console.error("Could not count a view:", error));
}

export interface Counts { impressions: number; views: number; enquiries: number }
export interface CountPair { recent: Counts; allTime: Counts }
const empty = (): Counts => ({ impressions: 0, views: 0, enquiries: 0 });

// Counts for every home of one owner, over the last `days` days and over all time.
export async function statsForOwner(ownerId: string, days: number) {
  const units = await prisma.unit.findMany({ where: { property: { ownerId } }, select: { id: true, propertyId: true } });
  const unitIds = units.map((unit) => unit.id);
  const since = new Date(today().getTime() - (days - 1) * 24 * 60 * 60 * 1000);
  const inUnits = { unitId: { in: unitIds } };

  const [viewAll, viewRecent, askAll, askRecent] = unitIds.length === 0 ? [[], [], [], []] : await Promise.all([
    prisma.unitStatDaily.groupBy({ by: ["unitId"], where: inUnits, _sum: { impressions: true, views: true } }),
    prisma.unitStatDaily.groupBy({ by: ["unitId"], where: { ...inUnits, day: { gte: since } }, _sum: { impressions: true, views: true } }),
    prisma.rentRequest.groupBy({ by: ["unitId"], where: inUnits, _count: { _all: true } }),
    prisma.rentRequest.groupBy({ by: ["unitId"], where: { ...inUnits, createdAt: { gte: since } }, _count: { _all: true } }),
  ]);

  const byUnit: Record<string, CountPair> = {};
  const pair = (unitId: string) => (byUnit[unitId] ??= { recent: empty(), allTime: empty() });
  for (const row of viewAll) Object.assign(pair(row.unitId).allTime, { impressions: row._sum.impressions ?? 0, views: row._sum.views ?? 0 });
  for (const row of viewRecent) Object.assign(pair(row.unitId).recent, { impressions: row._sum.impressions ?? 0, views: row._sum.views ?? 0 });
  for (const row of askAll) pair(row.unitId).allTime.enquiries = row._count._all;
  for (const row of askRecent) pair(row.unitId).recent.enquiries = row._count._all;

  const propertyOf = new Map(units.map((unit) => [unit.id, unit.propertyId]));
  const byProperty: Record<string, CountPair> = {};
  const total: CountPair = { recent: empty(), allTime: empty() };
  for (const unit of units) {
    const counts = pair(unit.id);
    const slot = (byProperty[propertyOf.get(unit.id)!] ??= { recent: empty(), allTime: empty() });
    for (const scope of ["recent", "allTime"] as const) {
      for (const key of ["impressions", "views", "enquiries"] as const) {
        slot[scope][key] += counts[scope][key];
        total[scope][key] += counts[scope][key];
      }
    }
  }
  return { days, total, byProperty, byUnit };
}
