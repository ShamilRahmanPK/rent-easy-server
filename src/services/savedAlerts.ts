import { env } from "../config/env.js";
import { prisma } from "../lib/prisma.js";
import { buildListingWhere, parseSearchQuery, publiclyVisible } from "./listingSearch.js";
import { notifyUser } from "./notifications.js";

const MINUTE_MS = 60 * 1000;

// Looks for homes that became visible since each saved search was last checked, and tells the renter about them.
// Runs in the background job; the search is checked again from "now" so nothing is reported twice.
export async function runSavedSearchAlerts(): Promise<number> {
  const searches = await prisma.savedSearch.findMany({ where: { alerts: true }, include: { user: { select: { status: true } } } });
  let alertsSent = 0;
  for (const search of searches) {
    const checkedAt = new Date();
    try {
      if (search.user.status !== "Active") {
        await prisma.savedSearch.update({ where: { id: search.id }, data: { lastCheckedAt: checkedAt } });
        continue;
      }
      const where = buildListingWhere(parseSearchQuery(search.query));
      const fresh = await prisma.unit.findMany({
        where: { AND: [where, { OR: [{ createdAt: { gt: search.lastCheckedAt } }, { property: { reviewedAt: { gt: search.lastCheckedAt } } }] }] },
        include: { property: { select: { name: true, city: true } } },
        orderBy: { createdAt: "desc" },
        take: 20,
      });
      await prisma.savedSearch.update({ where: { id: search.id }, data: { lastCheckedAt: checkedAt } });
      if (fresh.length === 0) continue;

      const examples = fresh.slice(0, 3).map((unit) => `${unit.property.name}, ${unit.unitNumber}`).join("; ");
      const count = fresh.length;
      await notifyUser({
        userId: search.userId,
        type: "saved_search.matches",
        title: `${count} new ${count === 1 ? "home matches" : "homes match"} “${search.name}”`,
        message: `${examples}${count > 3 ? " and more" : ""}.`,
        link: `/homes?${search.query}`,
        email: { template: "saved_search_matches", variables: { searchName: search.name, count: String(count), details: `${examples}${count > 3 ? " and more" : ""}` } },
      });
      alertsSent += 1;
    } catch (error) {
      console.error(`Saved search ${search.id} could not be checked:`, error);
    }
  }
  return alertsSent;
}

// People who saved a home hear when its rent goes down.
export async function notifyPriceDrop(unit: { id: string; unitNumber: string; propertyName: string }, oldRent: number, newRent: number, currency: string) {
  const savers = await prisma.savedHome.findMany({ where: { unitId: unit.id }, select: { userId: true } });
  const format = (value: number) => `${currency} ${value.toLocaleString("en-PH", { maximumFractionDigits: 0 })}`;
  const visible = await prisma.unit.count({ where: { id: unit.id, ...publiclyVisible } });
  if (visible === 0) return;
  await Promise.all(
    savers.map((saver) =>
      notifyUser({
        userId: saver.userId,
        type: "saved_home.price_drop",
        title: "The rent went down on a home you saved",
        message: `${unit.propertyName}, ${unit.unitNumber}: now ${format(newRent)} a month (was ${format(oldRent)}).`,
        link: `/residences/${unit.id}`,
        email: { template: "saved_home_price_drop", variables: { homeName: `${unit.propertyName}, ${unit.unitNumber}`, newRent: format(newRent), oldRent: format(oldRent) } },
      })
    )
  );
}

export const alertIntervalMs = () => Math.max(1, env.ALERT_INTERVAL_MINUTES) * MINUTE_MS;
