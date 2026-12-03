import { createHash, randomBytes } from "node:crypto";
import {
  type Actor,
  type AnswerRight,
  answerRightSchema,
  narrowerAnswer,
  type ProjectToken,
  type Token,
  type TokenCreate,
  type TokenCreated,
  type TokenRight,
  tokenRightSchema,
} from "@agentbox/shared";
import { and, eq } from "drizzle-orm";
import { record } from "./audit.ts";
import type { Db } from "./db/index.ts";
import { apiTokens, projects, projectTokenLimits } from "./db/schema.ts";
import { badRequest, HttpError, notFound } from "./errors.ts";

export const TOKEN_PREFIX = "abx_";
const hash = (secret: string) => createHash("sha256").update(secret).digest("hex");

type Row = typeof apiTokens.$inferSelect;

/** A token that was presented and is valid. */
export interface TokenAccess {
  id: number;
  name: string;
  rights: TokenRight[];
  answers: AnswerRight;
  projects: string[] | null;
}

export const forbidden = (message: string) => new HttpError(403, "forbidden", message);

/** manage includes every other right. */
export function hasRight(t: TokenAccess, right: TokenRight): boolean {
  return t.rights.includes(right) || t.rights.includes("manage");
}

export function reachesProject(t: TokenAccess, project: string): boolean {
  return t.projects === null || t.projects.includes(project);
}

export class Tokens {
  constructor(private db: Db) {}

  private view(r: Row): Token {
    return {
      id: r.id,
      name: r.name,
      prefix: r.prefix,
      rights: r.rights.map((x) => tokenRightSchema.parse(x)),
      answers: answerRightSchema.parse(r.answers),
      projects: r.projects ?? null,
      createdAt: r.createdAt,
      createdBy: r.createdBy,
      lastUsedAt: r.lastUsedAt,
      expiresAt: r.expiresAt,
    };
  }

  list(): Token[] {
    return this.db
      .select()
      .from(apiTokens)
      .all()
      .map((r) => this.view(r));
  }

  get(id: number): Token {
    const r = this.db.select().from(apiTokens).where(eq(apiTokens.id, id)).get();
    if (!r) throw notFound("Token");
    return this.view(r);
  }

  create(input: TokenCreate, actor: Actor): TokenCreated {
    if (this.db.select().from(apiTokens).where(eq(apiTokens.name, input.name)).get()) {
      throw badRequest(`There is already a token named ${input.name}`);
    }
    if (input.projects) {
      for (const p of input.projects) {
        if (!this.db.select({ id: projects.id }).from(projects).where(eq(projects.id, p)).get()) {
          throw badRequest(`No project ${p}`);
        }
      }
    }
    const secret = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
    const rights = [...new Set(input.rights)];
    const row = this.db
      .insert(apiTokens)
      .values({
        name: input.name,
        tokenHash: hash(secret),
        prefix: secret.slice(0, TOKEN_PREFIX.length + 6),
        rights,
        answers: input.answers,
        projects: input.projects ? [...new Set(input.projects)] : null,
        createdBy: actor.name,
        expiresAt: input.expiresInDays
          ? new Date(Date.now() + input.expiresInDays * 86_400_000).toISOString()
          : null,
      })
      .returning()
      .get();
    record(this.db, actor, "token.create", input.name, {
      rights,
      answers: input.answers,
      projects: input.projects,
    });
    return { ...this.view(row), secret };
  }

  revoke(id: number, actor: Actor): void {
    const t = this.get(id);
    this.db.delete(apiTokens).where(eq(apiTokens.id, id)).run();
    record(this.db, actor, "token.revoke", t.name);
  }

  /** The token behind a bearer value, or null if it is unknown or expired. */
  resolve(secret: string): TokenAccess | null {
    if (!secret.startsWith(TOKEN_PREFIX)) return null;
    const r = this.db
      .select()
      .from(apiTokens)
      .where(eq(apiTokens.tokenHash, hash(secret)))
      .get();
    if (!r) return null;
    if (r.expiresAt && Date.parse(r.expiresAt) < Date.now()) return null;
    if (!r.lastUsedAt || Date.now() - Date.parse(r.lastUsedAt) > 60_000) {
      this.db
        .update(apiTokens)
        .set({ lastUsedAt: new Date().toISOString() })
        .where(eq(apiTokens.id, r.id))
        .run();
    }
    const t = this.view(r);
    return { id: t.id, name: t.name, rights: t.rights, answers: t.answers, projects: t.projects };
  }

  // ---- what a project lets tokens answer

  private limitOf(project: string, token: number): AnswerRight | null {
    const r = this.db
      .select()
      .from(projectTokenLimits)
      .where(and(eq(projectTokenLimits.projectId, project), eq(projectTokenLimits.tokenId, token)))
      .get();
    return r ? answerRightSchema.parse(r.answers) : null;
  }

  /** The token's answer right in a project: its own, narrowed by the project. */
  answersIn(t: TokenAccess, project: string): AnswerRight {
    if (!reachesProject(t, project)) return "none";
    const limit = this.limitOf(project, t.id);
    return limit ? narrowerAnswer(t.answers, limit) : t.answers;
  }

  forProject(project: string): ProjectToken[] {
    return this.list()
      .filter((t) => t.projects === null || t.projects.includes(project))
      .map((t) => {
        const limit = this.limitOf(project, t.id);
        return { token: t, limit, effective: limit ? narrowerAnswer(t.answers, limit) : t.answers };
      });
  }

  /** Narrow (or stop narrowing, with null) what a token may answer in a project. */
  setLimit(project: string, token: number, answers: AnswerRight | null, actor: Actor): void {
    const t = this.get(token);
    const where = and(
      eq(projectTokenLimits.projectId, project),
      eq(projectTokenLimits.tokenId, token),
    );
    this.db.delete(projectTokenLimits).where(where).run();
    if (answers !== null) {
      this.db
        .insert(projectTokenLimits)
        .values({ projectId: project, tokenId: token, answers })
        .run();
    }
    record(this.db, actor, "token.limit", project, { token: t.name, answers });
  }
}
