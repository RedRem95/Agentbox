import type { Actor, EmbeddingSettings, EmbeddingSettingsInput } from "@agentbox/shared";
import { and, eq, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { record } from "./audit.ts";
import type { Db } from "./db/index.ts";
import { knowledgeChunks, knowledgeNotes } from "./db/schema.ts";
import type { Settings, Vault } from "./vault.ts";

/**
 * Embeddings (docs/CONCEPTS.md › Embeddings): an optional, external, OpenAI-compatible API
 * (`POST <base>/embeddings`). Notes are cut into sections; a background job asks the API for the
 * vectors of sections that have none from the current model. Search embeds the query and ranks
 * sections by cosine similarity, in memory: no extension, no model in agentbox.
 */

const KEY = "embeddings";
const SCOPE = "embeddings";
/** Sections per API call, and characters per section. */
const BATCH = 32;
const SECTION = 1500;

interface Config {
  baseUrl: string;
  model: string;
  dimensions: number | null;
}

/** The sections of a note to embed: its title, then the text cut at headings and paragraphs. */
export function sections(title: string, body: string): string[] {
  const parts: string[] = [];
  let current = "";
  const push = () => {
    if (current.trim()) parts.push(current.trim());
    current = "";
  };
  for (const block of body.split(/\n(?=#{1,6}\s)|\n{2,}/)) {
    if (/^#{1,6}\s/.test(block) && current.length > SECTION / 3) push();
    if (current.length + block.length > SECTION) push();
    if (block.length > SECTION) {
      for (let i = 0; i < block.length; i += SECTION) parts.push(block.slice(i, i + SECTION));
      continue;
    }
    current = current ? `${current}\n\n${block}` : block;
  }
  push();
  return (parts.length ? parts : [""]).slice(0, 200).map((p) => `${title}\n\n${p}`.trim());
}

const toBuffer = (v: Float32Array) => Buffer.from(v.buffer, v.byteOffset, v.byteLength);
const fromBuffer = (b: Buffer) =>
  new Float32Array(b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength));

function normalize(v: number[]): Float32Array {
  let n = 0;
  for (const x of v) n += x * x;
  const len = Math.sqrt(n) || 1;
  return Float32Array.from(v, (x) => x / len);
}

export class Embeddings {
  /** Replaced in tests and the demo. */
  fetch: (url: string, init?: RequestInit) => Promise<Response> = (url, init) => fetch(url, init);
  private running: Promise<void> | null = null;
  private again = false;
  private error: string | null = null;
  private lastRunAt: string | null = null;
  /** Vectors by section, loaded on the first search. */
  private cache = new Map<number, Float32Array>();
  private cacheModel: string | null = null;

  constructor(
    private db: Db,
    private settings: Settings,
    private vault: Vault,
  ) {}

  private config(): Config | null {
    const c = this.settings.get<Config>(KEY);
    return c?.baseUrl && c.model ? c : null;
  }

  /** What a vector is tagged with: another API, model or size means embed again. */
  private signature(c: Config): string {
    return `${c.baseUrl}|${c.model}|${c.dimensions ?? ""}`;
  }

  configured(): boolean {
    return this.config() !== null;
  }

  view(): EmbeddingSettings {
    const c = this.config();
    const sig = c ? this.signature(c) : null;
    const total = this.db.select({ n: sql<number>`count(*)` }).from(knowledgeChunks).get()?.n ?? 0;
    const done = sig
      ? (this.db
          .select({ n: sql<number>`count(*)` })
          .from(knowledgeChunks)
          .where(eq(knowledgeChunks.model, sig))
          .get()?.n ?? 0)
      : 0;
    return {
      baseUrl: c?.baseUrl ?? null,
      model: c?.model ?? null,
      dimensions: c?.dimensions ?? null,
      hasKey: !!this.vault.get(SCOPE, "apiKey"),
      status: { sections: total, embedded: done, error: this.error, lastRunAt: this.lastRunAt },
    };
  }

  set(input: EmbeddingSettingsInput, actor: Actor): EmbeddingSettings {
    if (input.apiKey === null) this.vault.remove(SCOPE, "apiKey");
    else if (input.apiKey) this.vault.set(SCOPE, "apiKey", input.apiKey);
    if (!input.baseUrl || !input.model) this.settings.set(KEY, { baseUrl: null, model: null });
    else {
      this.settings.set(KEY, {
        baseUrl: input.baseUrl,
        model: input.model,
        dimensions: input.dimensions ?? null,
      });
    }
    this.error = null;
    this.cache.clear();
    record(this.db, actor, "embeddings.set", null, {
      baseUrl: input.baseUrl,
      model: input.model,
      key: input.apiKey === null ? "removed" : input.apiKey ? "set" : "kept",
    });
    this.kick();
    return this.view();
  }

  /** Asks the API for vectors, normalized. */
  async embed(texts: string[], c = this.config()): Promise<Float32Array[]> {
    if (!c) throw new Error("No embedding model is set up");
    const key = this.vault.get(SCOPE, "apiKey");
    const res = await this.fetch(`${c.baseUrl}/embeddings`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(key ? { authorization: `Bearer ${key}` } : {}),
      },
      body: JSON.stringify({
        model: c.model,
        input: texts,
        ...(c.dimensions ? { dimensions: c.dimensions } : {}),
      }),
      signal: AbortSignal.timeout(60_000),
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = text.slice(0, 200);
      try {
        const j = JSON.parse(text) as { error?: { message?: string } | string };
        msg = typeof j.error === "string" ? j.error : (j.error?.message ?? msg);
      } catch {
        // not JSON
      }
      throw new Error(`${res.status} ${msg}`.trim());
    }
    const data = (JSON.parse(text) as { data?: { index?: number; embedding: number[] }[] }).data;
    if (!Array.isArray(data) || data.length !== texts.length) {
      throw new Error("The API answered without one vector per text");
    }
    return [...data]
      .sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
      .map((d) => normalize(d.embedding));
  }

  async test(): Promise<{ ok: boolean; dimensions: number | null; error: string | null }> {
    try {
      const [v] = await this.embed(["agentbox knowledge"]);
      this.error = null;
      return { ok: true, dimensions: v?.length ?? null, error: null };
    } catch (e) {
      return { ok: false, dimensions: null, error: (e as Error).message };
    }
  }

  /** A note was indexed: its sections, keeping vectors of sections whose text didn't change. */
  noteChanged(noteId: number, vaultId: string, title: string, body: string): void {
    const want = sections(title, body);
    const have = this.db
      .select()
      .from(knowledgeChunks)
      .where(eq(knowledgeChunks.noteId, noteId))
      .all();
    const bySeq = new Map(have.map((h) => [h.seq, h]));
    want.forEach((text, seq) => {
      const h = bySeq.get(seq);
      if (h?.text === text) return;
      if (h) {
        this.db
          .update(knowledgeChunks)
          .set({ text, model: null, vector: null })
          .where(eq(knowledgeChunks.id, h.id))
          .run();
        this.cache.delete(h.id);
      } else {
        this.db.insert(knowledgeChunks).values({ noteId, vaultId, seq, text }).run();
      }
    });
    for (const h of have) {
      if (h.seq >= want.length) {
        this.db.delete(knowledgeChunks).where(eq(knowledgeChunks.id, h.id)).run();
        this.cache.delete(h.id);
      }
    }
    this.kick();
  }

  /** Starts the background job (or makes it run once more). */
  kick(): void {
    if (!this.config()) return;
    if (this.running) {
      this.again = true;
      return;
    }
    this.running = this.work()
      .catch((e) => {
        this.error = (e as Error).message;
      })
      .finally(() => {
        this.running = null;
        this.lastRunAt = new Date().toISOString();
        if (this.again) {
          this.again = false;
          this.kick();
        }
      });
  }

  /** Waits for the background job (tests). */
  async idle(): Promise<void> {
    while (this.running) await this.running;
  }

  private async work(): Promise<void> {
    for (;;) {
      const c = this.config();
      if (!c) return;
      const sig = this.signature(c);
      const todo = this.db
        .select({ id: knowledgeChunks.id, text: knowledgeChunks.text })
        .from(knowledgeChunks)
        .where(or(isNull(knowledgeChunks.model), ne(knowledgeChunks.model, sig)))
        .limit(BATCH)
        .all();
      if (!todo.length) {
        this.error = null;
        return;
      }
      const vectors = await this.embed(
        todo.map((t) => t.text),
        c,
      );
      todo.forEach((t, i) => {
        const v = vectors[i] as Float32Array;
        this.db
          .update(knowledgeChunks)
          .set({ model: sig, vector: toBuffer(v) })
          .where(eq(knowledgeChunks.id, t.id))
          .run();
        this.cache.set(t.id, v);
      });
      this.error = null;
    }
  }

  /**
   * Notes of these vaults by meaning: the best section of each, most similar first. Null when
   * embeddings are off or the query can't be embedded (search falls back to text then).
   */
  async search(
    q: string,
    vaults: string[],
    limit: number,
  ): Promise<{ noteId: number; score: number; text: string }[] | null> {
    const c = this.config();
    if (!c || !vaults.length || !q.trim()) return null;
    const sig = this.signature(c);
    let query: Float32Array;
    try {
      [query] = (await this.embed([q.trim().slice(0, 2000)], c)) as [Float32Array];
    } catch (e) {
      this.error = (e as Error).message;
      return null;
    }
    if (this.cacheModel !== sig) {
      this.cache.clear();
      this.cacheModel = sig;
    }
    const rows = this.db
      .select({
        id: knowledgeChunks.id,
        noteId: knowledgeChunks.noteId,
        text: knowledgeChunks.text,
        vector: knowledgeChunks.vector,
      })
      .from(knowledgeChunks)
      .where(and(inArray(knowledgeChunks.vaultId, vaults), eq(knowledgeChunks.model, sig)))
      .all();
    const best = new Map<number, { score: number; text: string }>();
    for (const r of rows) {
      if (!r.vector) continue;
      let v = this.cache.get(r.id);
      if (!v) {
        v = fromBuffer(r.vector);
        this.cache.set(r.id, v);
      }
      if (v.length !== query.length) continue;
      let score = 0;
      for (let i = 0; i < v.length; i++) score += (v[i] as number) * (query[i] as number);
      const b = best.get(r.noteId);
      if (!b || score > b.score) best.set(r.noteId, { score, text: r.text });
    }
    return [...best.entries()]
      .map(([noteId, b]) => ({ noteId, ...b }))
      .sort((a, b) => b.score - a.score)
      .slice(0, limit);
  }

  /** Notes indexed before embeddings were set up get their sections (once, at start). */
  backfill(): void {
    const missing = this.db
      .select({
        id: knowledgeNotes.id,
        vaultId: knowledgeNotes.vaultId,
        title: knowledgeNotes.title,
        body: knowledgeNotes.body,
      })
      .from(knowledgeNotes)
      .where(
        sql`NOT EXISTS (SELECT 1 FROM knowledge_chunks c WHERE c.note_id = ${knowledgeNotes.id})`,
      )
      .all();
    for (const n of missing) this.noteChanged(n.id, n.vaultId, n.title, n.body);
    this.kick();
  }
}
