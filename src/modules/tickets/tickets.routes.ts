import { Router } from "express";
import { currentUser, requireAuth } from "../../middleware/auth.js";
import { listTickets } from "../../services/tickets.js";

// Mounted at /api/tickets. One list of everything that needs a person, for whoever is asking.
const ticketsRouter = Router();
ticketsRouter.use(requireAuth);

ticketsRouter.get("/", async (request, response) => {
  const items = await listTickets(currentUser(request));
  response.json({ items, mine: items.filter((item) => item.mine).length });
});

export default ticketsRouter;
