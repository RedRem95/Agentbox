import { randomBytes } from "node:crypto";
import type { Actor, Passkey } from "@agentbox/shared";
import {
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  generateAuthenticationOptions,
  generateRegistrationOptions,
  type PublicKeyCredentialCreationOptionsJSON,
  type PublicKeyCredentialRequestOptionsJSON,
  type RegistrationResponseJSON,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from "@simplewebauthn/server";
import { and, eq } from "drizzle-orm";
import { record } from "./audit.ts";
import type { Db } from "./db/index.ts";
import { passkeys, users } from "./db/schema.ts";
import { badRequest, HttpError, notFound } from "./errors.ts";

const CHALLENGE_MS = 5 * 60_000;

/** Where the browser talks to us: the origin and the RP ID (its host name). */
export interface Site {
  origin: string;
  rpId: string;
}

const b64 = (b: Uint8Array) => Buffer.from(b).toString("base64url");
const unb64 = (s: string) => new Uint8Array(Buffer.from(s, "base64url"));

/**
 * WebAuthn passkeys next to the password. Challenges live in memory for a few minutes: one per
 * signed-in session for registration, one per random ID for sign-in.
 */
export class Passkeys {
  private challenges = new Map<string, { challenge: string; until: number }>();

  constructor(private db: Db) {}

  private keep(key: string, challenge: string): void {
    const now = Date.now();
    for (const [k, v] of this.challenges) if (v.until < now) this.challenges.delete(k);
    this.challenges.set(key, { challenge, until: now + CHALLENGE_MS });
  }

  private take(key: string): string {
    const c = this.challenges.get(key);
    this.challenges.delete(key);
    if (!c || c.until < Date.now()) {
      throw new HttpError(400, "challenge_expired", "That took too long. Try again.");
    }
    return c.challenge;
  }

  list(userId: number): Passkey[] {
    return this.db
      .select()
      .from(passkeys)
      .where(eq(passkeys.userId, userId))
      .all()
      .map((r) => ({ id: r.id, name: r.name, createdAt: r.createdAt, lastUsedAt: r.lastUsedAt }));
  }

  count(): number {
    return this.db.select({ id: passkeys.id }).from(passkeys).all().length;
  }

  async registrationOptions(
    user: { id: number; name: string },
    sessionKey: string,
    site: Site,
  ): Promise<PublicKeyCredentialCreationOptionsJSON> {
    const existing = this.db.select().from(passkeys).where(eq(passkeys.userId, user.id)).all();
    const options = await generateRegistrationOptions({
      rpName: "agentbox",
      rpID: site.rpId,
      userName: user.name,
      userID: new TextEncoder().encode(`agentbox-user-${user.id}`),
      attestationType: "none",
      excludeCredentials: existing.map((r) => ({
        id: r.id,
        transports: r.transports as AuthenticatorTransportFuture[],
      })),
      authenticatorSelection: { residentKey: "required", userVerification: "preferred" },
    });
    this.keep(`reg:${sessionKey}`, options.challenge);
    return options;
  }

  async register(
    user: { id: number; name: string },
    sessionKey: string,
    site: Site,
    name: string,
    response: RegistrationResponseJSON,
    actor: Actor,
  ): Promise<Passkey> {
    const expectedChallenge = this.take(`reg:${sessionKey}`);
    let result: Awaited<ReturnType<typeof verifyRegistrationResponse>>;
    try {
      result = await verifyRegistrationResponse({
        response,
        expectedChallenge,
        expectedOrigin: site.origin,
        expectedRPID: site.rpId,
        requireUserVerification: false,
      });
    } catch (e) {
      throw badRequest(`The passkey could not be checked: ${(e as Error).message}`);
    }
    if (!result.verified) throw badRequest("The passkey could not be checked");
    const c = result.registrationInfo.credential;
    this.db
      .insert(passkeys)
      .values({
        id: c.id,
        userId: user.id,
        name: name.trim() || "Passkey",
        publicKey: b64(c.publicKey),
        counter: c.counter,
        transports: c.transports ?? [],
      })
      .run();
    record(this.db, actor, "passkey.add", name);
    return this.list(user.id).find((p) => p.id === c.id) as Passkey;
  }

  remove(userId: number, id: string, actor: Actor): void {
    const r = this.db
      .select()
      .from(passkeys)
      .where(and(eq(passkeys.id, id), eq(passkeys.userId, userId)))
      .get();
    if (!r) throw notFound("Passkey");
    this.db.delete(passkeys).where(eq(passkeys.id, id)).run();
    record(this.db, actor, "passkey.remove", r.name);
  }

  /** Options for signing in; the browser offers the passkeys it has for this site. */
  async signInOptions(
    site: Site,
  ): Promise<{ id: string; options: PublicKeyCredentialRequestOptionsJSON }> {
    const options = await generateAuthenticationOptions({
      rpID: site.rpId,
      userVerification: "preferred",
    });
    const id = randomBytes(12).toString("base64url");
    this.keep(`auth:${id}`, options.challenge);
    return { id, options };
  }

  /** Checks a sign-in; returns the user it belongs to. */
  async signIn(
    id: string,
    site: Site,
    response: AuthenticationResponseJSON,
  ): Promise<{ userId: number; username: string; passkey: string }> {
    const expectedChallenge = this.take(`auth:${id}`);
    const r = this.db.select().from(passkeys).where(eq(passkeys.id, response.id)).get();
    if (!r) throw new HttpError(401, "bad_credentials", "This passkey is not known here");
    let result: Awaited<ReturnType<typeof verifyAuthenticationResponse>>;
    try {
      result = await verifyAuthenticationResponse({
        response,
        expectedChallenge,
        expectedOrigin: site.origin,
        expectedRPID: site.rpId,
        requireUserVerification: false,
        credential: {
          id: r.id,
          publicKey: unb64(r.publicKey),
          counter: r.counter,
          transports: r.transports as AuthenticatorTransportFuture[],
        },
      });
    } catch (e) {
      throw new HttpError(
        401,
        "bad_credentials",
        `Passkey sign-in failed: ${(e as Error).message}`,
      );
    }
    if (!result.verified) throw new HttpError(401, "bad_credentials", "Passkey sign-in failed");
    this.db
      .update(passkeys)
      .set({
        counter: result.authenticationInfo.newCounter,
        lastUsedAt: new Date().toISOString(),
      })
      .where(eq(passkeys.id, r.id))
      .run();
    const u = this.db.select().from(users).where(eq(users.id, r.userId)).get();
    if (!u) throw new HttpError(401, "bad_credentials", "This passkey is not known here");
    return { userId: u.id, username: u.username, passkey: r.name };
  }
}
