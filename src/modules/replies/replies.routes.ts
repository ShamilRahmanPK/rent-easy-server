import { Router } from "express";
import { z } from "zod";
import { writeAudit } from "../../lib/audit.js";
import { notFound } from "../../lib/errors.js";
import { prisma } from "../../lib/prisma.js";
import { routeParam } from "../../lib/http.js";
import { currentUser, requireAuth, requireRole, requireStaff } from "../../middleware/auth.js";

// Saved replies: ready-made messages the team can drop into a ticket conversation.
const repliesRouter = Router();
repliesRouter.use(requireAuth, requireStaff);

const KINDS = ["all", "rent", "repair", "payment", "moveout", "deposit"] as const;

const fields = z.object({
  title: z.string().trim().min(1, "Give the reply a short title").max(120),
  body: z.string().trim().min(1, "Write the reply").max(3000),
  kind: z.enum(KINDS).default("all"),
  active: z.boolean().default(true),
});

const serialize = (row: { id: string; title: string; body: string; kind: string; sortOrder: number; active: boolean; updatedAt: Date }) => ({
  id: row.id,
  title: row.title,
  body: row.body,
  kind: row.kind,
  sortOrder: row.sortOrder,
  active: row.active,
  updatedAt: row.updatedAt,
});

// Everyone on the team can use the replies; the list the picker shows is the active ones.
// The management page asks for all of them with ?all=1.
repliesRouter.get("/", async (request, response) => {
  const everything = request.query.all === "1";
  const kind = typeof request.query.kind === "string" && (KINDS as readonly string[]).includes(request.query.kind) ? request.query.kind : undefined;
  const rows = await prisma.replyTemplate.findMany({
    where: { ...(everything ? {} : { active: true }), ...(kind ? { kind: { in: ["all", kind] } } : {}) },
    orderBy: [{ sortOrder: "asc" }, { title: "asc" }],
    take: 200,
  });
  // Replies for every kind of ticket first, then by kind, in the order the team set.
  rows.sort((a, b) => KINDS.indexOf(a.kind as (typeof KINDS)[number]) - KINDS.indexOf(b.kind as (typeof KINDS)[number]) || a.sortOrder - b.sortOrder || a.title.localeCompare(b.title));
  response.json({ items: rows.map(serialize) });
});

// Writing and removing replies is for admins.
const adminOnly = requireRole("admin", "super_admin");

repliesRouter.post("/", adminOnly, async (request, response) => {
  const user = currentUser(request);
  const input = fields.parse(request.body);
  const last = await prisma.replyTemplate.aggregate({ _max: { sortOrder: true } });
  const created = await prisma.replyTemplate.create({ data: { ...input, sortOrder: (last._max.sortOrder ?? 0) + 10, createdById: user.id } });
  await writeAudit({ request, actorId: user.id, action: "reply.create", entity: "ReplyTemplate", entityId: created.id, after: { title: created.title, kind: created.kind } });
  response.status(201).json(serialize(created));
});

repliesRouter.patch("/:id", adminOnly, async (request, response) => {
  const user = currentUser(request);
  const id = routeParam(request, "id");
  const existing = await prisma.replyTemplate.findUnique({ where: { id } });
  if (!existing) throw notFound("That reply is not here any more");
  const input = fields.partial().strict().parse(request.body);
  const updated = await prisma.replyTemplate.update({ where: { id }, data: input });
  await writeAudit({ request, actorId: user.id, action: "reply.update", entity: "ReplyTemplate", entityId: id, before: { title: existing.title, active: existing.active }, after: { title: updated.title, active: updated.active } });
  response.json(serialize(updated));
});

repliesRouter.delete("/:id", adminOnly, async (request, response) => {
  const user = currentUser(request);
  const id = routeParam(request, "id");
  const result = await prisma.replyTemplate.deleteMany({ where: { id } });
  if (result.count === 0) throw notFound("That reply is not here any more");
  await writeAudit({ request, actorId: user.id, action: "reply.delete", entity: "ReplyTemplate", entityId: id });
  response.status(204).end();
});

export default repliesRouter;
