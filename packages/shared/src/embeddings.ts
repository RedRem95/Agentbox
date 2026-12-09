import { z } from "zod";

/**
 * Embeddings (docs/CONCEPTS.md › Embeddings): an optional external API that turns text into
 * vectors, for search by meaning. Always an OpenAI-compatible `POST <base>/embeddings` (OpenAI,
 * Mistral, Ollama, LM Studio, vLLM, …), never a model inside agentbox. Without it, search is
 * full-text only.
 */

export const embeddingSettingsSchema = z
  .object({
    /** Off when null: full-text search only. */
    baseUrl: z.string().nullable(),
    model: z.string().nullable(),
    /** Ask the API for vectors of this size (models that support it); null: the model's own. */
    dimensions: z.number().int().nullable(),
    /** Whether an API key is stored (it is never returned). */
    hasKey: z.boolean(),
    status: z.object({
      /** Text sections of notes, and how many have a vector from the current model. */
      sections: z.number().int(),
      embedded: z.number().int(),
      /** The last error from the API, until a call works again. */
      error: z.string().nullable(),
      lastRunAt: z.string().nullable(),
    }),
  })
  .meta({ id: "EmbeddingSettings" });
export type EmbeddingSettings = z.infer<typeof embeddingSettingsSchema>;

export const embeddingSettingsInputSchema = z
  .object({
    /** null switches embeddings off. */
    baseUrl: z
      .string()
      .trim()
      .regex(/^https?:\/\/[^\s]+$/, "An address like https://api.openai.com/v1")
      .transform((u) => u.replace(/\/+$/, ""))
      .nullable(),
    model: z.string().trim().min(1).max(200).nullable(),
    dimensions: z.number().int().min(16).max(8192).nullable().optional(),
    /** A new key; null removes the stored one; leave it out to keep it. */
    apiKey: z.string().trim().max(500).nullable().optional(),
  })
  .meta({ id: "EmbeddingSettingsInput" });
export type EmbeddingSettingsInput = z.infer<typeof embeddingSettingsInputSchema>;

export const embeddingTestSchema = z
  .object({
    ok: z.boolean(),
    dimensions: z.number().int().nullable(),
    error: z.string().nullable(),
  })
  .meta({ id: "EmbeddingTest" });
