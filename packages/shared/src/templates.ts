import { z } from "zod";
import { actorSchema } from "./actor.ts";

/**
 * Project templates: a project's configuration without its repositories (toolchains, helpers,
 * agents, instructions, files, desktop, …), in the .agentbox.yaml format. Built-in starters ship
 * with agentbox; users save their own from a project or import them.
 */

export const templateSummarySchema = z.object({
  toolchains: z.array(z.string()),
  helpers: z.array(z.string()),
  agents: z.array(z.string()),
  browser: z.boolean(),
  desktop: z.boolean(),
});
export type TemplateSummary = z.infer<typeof templateSummarySchema>;

export const templateSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    description: z.string(),
    /** Ships with agentbox; can be hidden, not changed. */
    builtin: z.boolean(),
    /** Hidden from the new project page (built-ins only). */
    hidden: z.boolean(),
    yaml: z.string(),
    summary: templateSummarySchema,
    createdBy: actorSchema.nullable(),
    createdAt: z.string().nullable(),
    updatedAt: z.string().nullable(),
  })
  .meta({ id: "Template" });
export type Template = z.infer<typeof templateSchema>;

const templateName = z.string().trim().min(1).max(80);
const templateDescription = z.string().trim().max(500);

export const templateCreateSchema = z
  .union([
    z.object({
      name: templateName,
      description: templateDescription.optional(),
      /** Project YAML; repositories in it are left out. */
      yaml: z.string().min(1).max(200_000),
    }),
    z.object({
      name: templateName,
      description: templateDescription.optional(),
      /** Save this project's configuration as a template. */
      project: z.string(),
    }),
  ])
  .meta({ id: "TemplateCreate" });
export type TemplateCreate = z.infer<typeof templateCreateSchema>;

export const templatePatchSchema = z
  .object({
    name: templateName.optional(),
    description: templateDescription.optional(),
    yaml: z.string().min(1).max(200_000).optional(),
    /** Built-ins: hide or show on the new project page. */
    hidden: z.boolean().optional(),
  })
  .meta({ id: "TemplatePatch" });
export type TemplatePatch = z.infer<typeof templatePatchSchema>;
