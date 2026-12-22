import { prisma } from "../lib/prisma.js";
import { processMailQueue } from "../services/mailer.js";
import { generateDueInvoices } from "../services/billing.js";
import { prepareMonthlyDrafts } from "../services/payouts.js";
import { expireReservations, nudgeStaleCases } from "../services/cases.js";
import { closeStaleResolved } from "../services/maintenance.js";
import { alertIntervalMs, runSavedSearchAlerts } from "../services/savedAlerts.js";
import { backfillMediumPhotos } from "../services/files.js";
import { tidyCityNames } from "../services/tidyData.js";
import { completeDueTransfers } from "../services/transfers.js";

const DAY_MS = 24 * 60 * 60 * 1000;

async function cleanup() {
  const now = Date.now();
  const [notifications, tokens, mail] = await Promise.all([
    // Notifications are kept for 90 days.
    prisma.notification.deleteMany({ where: { createdAt: { lt: new Date(now - 90 * DAY_MS) } } }),
    prisma.authToken.deleteMany({ where: { expiresAt: { lt: new Date(now - 7 * DAY_MS) } } }),
    prisma.mailJob.deleteMany({ where: { status: "Sent", sentAt: { lt: new Date(now - 90 * DAY_MS) } } }),
  ]);
  const total = notifications.count + tokens.count + mail.count;
  if (total > 0) console.log(`[jobs] cleanup removed ${total} old records`);
}

function safely(name: string, task: () => Promise<unknown>) {
  return () => {
    task().catch((error) => console.error(`[jobs] ${name} failed:`, error));
  };
}

// Background work that runs inside the API process. Safe to run on more than one instance:
// mail jobs are claimed before sending, and cleanup is idempotent.
export function startJobs(): () => void {
  const timers = [
    setInterval(safely("mail queue", () => processMailQueue()), 10_000),
    // Ownership transfers whose hold has ended become final.
    setInterval(safely("transfers", () => completeDueTransfers()), 60_000),
    // New homes that match a renter's saved searches.
    setInterval(safely("saved search alerts", () => runSavedSearchAlerts()), alertIntervalMs()),
    // Homes held for a renter are released when the hold runs out, and cases nobody touched are brought back to the team.
    setInterval(safely("case holds", () => expireReservations()), 5 * 60 * 1000),
    setInterval(safely("case reminders", () => nudgeStaleCases()), 60 * 60 * 1000),
    // Rent bills are made ahead of each month.
    setInterval(safely("rent bills", () => generateDueInvoices()), 6 * 60 * 60 * 1000),
    setTimeout(safely("rent bills", () => generateDueInvoices()), 90_000),
    setInterval(safely("owner payouts", () => prepareMonthlyDrafts()), 6 * 60 * 60 * 1000),
    setTimeout(safely("owner payouts", () => prepareMonthlyDrafts()), 120_000),
    // Fixed problems the tenant never confirmed close after a week.
    setInterval(safely("maintenance", () => closeStaleResolved()), 60 * 60 * 1000),
    setInterval(safely("cleanup", cleanup), 6 * 60 * 60 * 1000),
    setTimeout(safely("cleanup", cleanup), 60_000),
    setTimeout(safely("city names", () => tidyCityNames()), 15_000),
    setTimeout(safely("photo sizes", () => backfillMediumPhotos()), 45_000),
  ];
  timers.forEach((timer) => timer.unref());
  return () => timers.forEach((timer) => clearInterval(timer));
}
