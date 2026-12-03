import { z } from "zod";

/**
 * The RustDesk address book agentbox keeps in sync (docs/CONCEPTS.md › Desktop): an entry per box
 * with RustDesk, in one account's personal address book, a shared one, or several accounts'.
 * Works with every API server that speaks RustDesk's client API (lejianwen/rustdesk-api, Server
 * Pro, …).
 */

export const rustdeskAbAccountSchema = z.object({
  username: z.string().trim().min(1).max(100),
  /** Write-only: stored encrypted, never returned. Omitted: keep the stored one. */
  password: z.string().min(1).max(200).optional(),
});

export const rustdeskAddressBookSchema = z
  .object({
    enabled: z.boolean(),
    /** One account's personal address book, or a shared one (by name) that account can write. */
    target: z.enum(["personal", "shared"]),
    sharedName: z.string().trim().max(100),
    /** With "personal": every account gets the entries in its own address book. */
    accounts: z.array(rustdeskAbAccountSchema).max(10),
    /** `{project}`, `{name}`, `{id}`, `{server}` (this agentbox's host name). */
    alias: z.string().trim().min(1).max(100),
    tags: z.array(z.string().trim().min(1).max(40)).max(10),
    /** Put the box's password into the entry (shared address books use it to connect). */
    password: z.boolean(),
    /** LAN only: the host clients reach the boxes on (e.g. a LAN or Tailscale name). */
    lanHost: z.string().trim().max(253),
  })
  .meta({ id: "RustDeskAddressBook" });
export type RustDeskAddressBook = z.infer<typeof rustdeskAddressBookSchema>;

export const DEFAULT_RUSTDESK_AB: RustDeskAddressBook = {
  enabled: false,
  target: "personal",
  sharedName: "agentbox",
  accounts: [],
  alias: "{name}",
  tags: ["agentbox"],
  password: true,
  lanHost: "",
};

export const rustdeskAbStatusSchema = z.object({
  username: z.string(),
  at: z.string().nullable(),
  ok: z.boolean(),
  error: z.string().nullable(),
  entries: z.number().int(),
});
export type RustDeskAbStatus = z.infer<typeof rustdeskAbStatusSchema>;

export const rustdeskAddressBookInfoSchema = rustdeskAddressBookSchema
  .omit({ accounts: true })
  .extend({
    accounts: z.array(z.object({ username: z.string(), passwordSet: z.boolean() })),
    status: z.array(rustdeskAbStatusSchema),
    /** Projects that stay out of the address book. */
    off: z.array(z.string()),
  })
  .meta({ id: "RustDeskAddressBookInfo" });
export type RustDeskAddressBookInfo = z.infer<typeof rustdeskAddressBookInfoSchema>;

/** Fills the alias template. */
export function rustdeskAlias(
  template: string,
  v: { project: string; name: string; id: string; server: string },
): string {
  return template
    .replace(/\{project\}/g, v.project)
    .replace(/\{name\}/g, v.name)
    .replace(/\{id\}/g, v.id)
    .replace(/\{server\}/g, v.server)
    .slice(0, 100);
}
