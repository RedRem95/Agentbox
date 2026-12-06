import { z } from "zod";

/** Search across projects, sessions, tasks and chat messages (Ctrl+K and the API). */

export const searchKindSchema = z.enum(["project", "session", "task", "message"]);
export type SearchKind = z.infer<typeof searchKindSchema>;

/** Marks around the matched text in a snippet. */
export const MATCH_START = "\u0002";
export const MATCH_END = "\u0003";

export const searchResultSchema = z
  .object({
    kind: searchKindSchema,
    /** Project, session or task ID; for messages the event ID. */
    id: z.string(),
    project: z.string(),
    projectName: z.string(),
    title: z.string(),
    /** Text around the match, with MATCH_START / MATCH_END around the matched part. */
    snippet: z.string().nullable(),
    /** The session a message is in. */
    session: z.string().nullable(),
    at: z.string().nullable(),
  })
  .meta({ id: "SearchResult" });
export type SearchResult = z.infer<typeof searchResultSchema>;

export const searchResultsSchema = z
  .object({ query: z.string(), results: z.array(searchResultSchema) })
  .meta({ id: "SearchResults" });
export type SearchResults = z.infer<typeof searchResultsSchema>;
