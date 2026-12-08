import { Router } from "express";
import { z } from "zod";
import { notFound } from "../../lib/errors.js";
import { currentUser, requireAuth } from "../../middleware/auth.js";
import { listTickets } from "../../services/tickets.js";

// Mounted at /api/tickets. One list of everything that needs a person, for whoever is asking.
const ticketsRouter = Router();
ticketsRouter.use(requireAuth);

const querySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(5).max(100).default(25),
  filter: z.enum(["me", "all"]).default("all"),
  kind: z.enum(["rent", "repair", "payment", "moveout", "deposit"]).optional(),
  q: z.string().trim().max(100).optional(),
  waiting: z.enum(["team", "owner", "renter", "accountant"]).optional(),
  sort: z.enum(["new", "old"]).default("new"),
});

// One page at a time, so a thousand tickets never reach the browser together.
ticketsRouter.get("/", async (request, response) => {
  const query = querySchema.parse(request.query);
  const all = await listTickets(currentUser(request));
  const needle = query.q?.toLowerCase();
  const matches = all.filter((item) =>
    (query.filter === "all" || item.mine) &&
    (!query.kind || item.kind === query.kind) &&
    (!query.waiting || item.waiting === query.waiting) &&
    (!needle || [item.title, item.place, item.who, item.type].some((text) => text.toLowerCase().includes(needle))),
  );
  if (query.sort === "old") matches.reverse();
  const pages = Math.max(1, Math.ceil(matches.length / query.pageSize));
  const page = Math.min(query.page, pages);
  const start = (page - 1) * query.pageSize;
  response.json({
    items: matches.slice(start, start + query.pageSize),
    total: matches.length,
    page,
    pages,
    mine: all.filter((item) => item.mine).length,
    all: all.length,
    // How many of each type, for the summary cards. These ignore the search and filters.
    kinds: all.reduce<Record<string, number>>((sum, item) => ({ ...sum, [item.kind]: (sum[item.kind] ?? 0) + 1 }), {}),
  });
});

// One ticket, for its own page.
ticketsRouter.get("/:key", async (request, response) => {
  const all = await listTickets(currentUser(request));
  const ticket = all.find((item) => item.key === request.params.key);
  if (!ticket) throw notFound("This ticket is not here any more. It may be finished.");
  response.json(ticket);
});

export default ticketsRouter;
