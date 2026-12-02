import { z } from "zod";

export const actorSchema = z.object({
  kind: z.enum(["user", "token", "system"]),
  name: z.string(),
  via: z.enum(["web", "cli", "api", "mcp", "system"]),
});
export type Actor = z.infer<typeof actorSchema>;
