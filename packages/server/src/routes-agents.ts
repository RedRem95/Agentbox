import {
  agentDefaultsSchema,
  agentInfoSchema,
  answerSchema,
  askSchema,
  desktopInfoSchema,
  instructionsSettingsSchema,
  projectAgentsSchema,
  projectAgentsSetSchema,
  projectSchema,
  promptSchema,
  pushDevicePatchSchema,
  pushDeviceSchema,
  pushSubscriptionSchema,
  questionSchema,
  rustdeskSettingsInfoSchema,
  rustdeskSettingsSchema,
  secretDeclSchema,
  secretValueSchema,
  sessionCreateSchema,
  sessionEventSchema,
  sessionModelSchema,
  sessionSchema,
} from "@agentbox/shared";
import { createRoute, type OpenAPIHono, z } from "@hono/zod-openapi";
import { sees } from "./access.ts";
import type { Agents } from "./agents.ts";
import { record } from "./audit.ts";
import type { Boxes } from "./boxes.ts";
import type { Db } from "./db/index.ts";
import { HttpError } from "./errors.ts";
import { body, type Env, errors, idParam, json } from "./http.ts";
import type { Links } from "./link.ts";
import type { Projects } from "./projects.ts";
import type { Push } from "./push.ts";
import type { Hub, HubMessage, Questions, Sessions } from "./sessions.ts";
import type { Tokens } from "./tokens.ts";
import { forbidden } from "./tokens.ts";
import type { Vault } from "./vault.ts";

export interface AgentServices {
  db: Db;
  agents: Agents;
  projects: Projects;
  sessions: Sessions;
  questions: Questions;
  links: Links;
  push: Push;
  hub: Hub;
  vault: Vault;
  boxes: Boxes;
  tokens: Tokens;
}

const sessionParam = z.object({
  sid: z
    .string()
    .regex(/^[a-z0-9]{1,20}$/)
    .openapi({ param: { name: "sid", in: "path" } }),
});
const questionParam = z.object({
  qid: z.coerce
    .number()
    .int()
    .openapi({ param: { name: "qid", in: "path" } }),
});
const envParam = z.object({
  env: z
    .string()
    .regex(/^[A-Z_][A-Z0-9_]{0,63}$/)
    .openapi({ param: { name: "env", in: "path" } }),
});
const secretParam = idParam.extend({
  name: z
    .string()
    .regex(/^[a-z0-9][a-z0-9-]{0,39}$/)
    .openapi({ param: { name: "name", in: "path" } }),
});
const ok = json(z.object({ ok: z.boolean() }), "Done");

export { boxScope } from "./agents.ts";

/** A server-sent event stream fed by the hub; ends when the client goes away. */
function sse(
  signal: AbortSignal,
  subscribe: (send: (event: string, data: unknown) => void) => () => void,
): Response {
  const enc = new TextEncoder();
  let stop = () => {};
  const stream = new ReadableStream({
    start(controller) {
      const send = (event: string, data: unknown) => {
        try {
          controller.enqueue(enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
        } catch {
          stop();
        }
      };
      const unsubscribe = subscribe(send);
      const ping = setInterval(() => {
        try {
          controller.enqueue(enc.encode(": keep-alive\n\n"));
        } catch {
          stop();
        }
      }, 25_000);
      stop = () => {
        clearInterval(ping);
        unsubscribe();
        try {
          controller.close();
        } catch {
          // closed already
        }
      };
      signal.addEventListener("abort", () => stop());
      send("ready", {});
    },
    cancel() {
      stop();
    },
  });
  return new Response(stream, {
    headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
  });
}

const eventStream = {
  200: { content: { "text/event-stream": { schema: z.string() } }, description: "Events" },
  ...errors,
};

export function agentRoutes(app: OpenAPIHono<Env>, s: AgentServices) {
  const { agents, projects, sessions, questions, links, push, hub } = s;

  // ---- settings

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/settings/agents",
      tags: ["Agents"],
      summary: "Agent defaults every project inherits",
      responses: { 200: json(agentDefaultsSchema, "Defaults"), ...errors },
    }),
    (c) => c.json(agents.defaults(), 200),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/settings/agents",
      tags: ["Agents"],
      summary: "Change the agent defaults; running boxes get them at once",
      request: body(agentDefaultsSchema),
      responses: { 200: json(agentDefaultsSchema, "Defaults"), ...errors },
    }),
    (c) => c.json(agents.setDefaults(c.req.valid("json"), c.get("actor")), 200),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/agents",
      tags: ["Agents"],
      summary: "Supported agents, their API keys (set or not) and logins",
      responses: { 200: json(z.array(agentInfoSchema), "Agents"), ...errors },
    }),
    (c) => c.json(agents.info(), 200),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/agents/keys/{env}",
      tags: ["Agents"],
      summary:
        "Store an API key or token an agent uses instead of a login (all boxes, after a recreate)",
      request: { params: envParam, ...body(secretValueSchema) },
      responses: { 200: ok, ...errors },
    }),
    (c) => {
      agents.setKey(c.req.valid("param").env, c.req.valid("json").value, c.get("actor"));
      return c.json({ ok: true }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/api/v1/agents/keys/{env}",
      tags: ["Agents"],
      summary: "Remove a stored API key",
      request: { params: envParam },
      responses: { 200: ok, ...errors },
    }),
    (c) => {
      agents.setKey(c.req.valid("param").env, null, c.get("actor"));
      return c.json({ ok: true }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/settings/instructions",
      tags: ["Agents"],
      summary: "Global instructions and files for every box",
      responses: { 200: json(instructionsSettingsSchema, "Instructions and files"), ...errors },
    }),
    (c) => c.json(agents.instructionsSettings(), 200),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/settings/instructions",
      tags: ["Agents"],
      summary: "Change the global instructions and files; running boxes get them at once",
      request: body(instructionsSettingsSchema),
      responses: { 200: json(instructionsSettingsSchema, "Instructions and files"), ...errors },
    }),
    (c) => c.json(agents.setInstructionsSettings(c.req.valid("json"), c.get("actor")), 200),
  );

  const rustdeskInfo = () => {
    const r = s.boxes.rustdeskRange();
    return {
      ...agents.rustdesk(),
      sharedPasswordSet: agents.rustdeskSharedPasswordSet(),
      directPorts: `${r.from}–${r.to} on ${r.bind}`,
    };
  };

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/settings/rustdesk",
      tags: ["Agents"],
      summary: "How boxes with RustDesk are reached: servers, direct access, password",
      responses: { 200: json(rustdeskSettingsInfoSchema, "RustDesk settings"), ...errors },
    }),
    (c) => c.json(rustdeskInfo(), 200),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/settings/rustdesk",
      tags: ["Agents"],
      summary: "Change the RustDesk settings; boxes with RustDesk get them with a recreate",
      request: body(rustdeskSettingsSchema),
      responses: { 200: json(rustdeskSettingsInfoSchema, "RustDesk settings"), ...errors },
    }),
    (c) => {
      agents.setRustdesk(c.req.valid("json"), c.get("actor"));
      return c.json(rustdeskInfo(), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/settings/rustdesk/password",
      tags: ["Agents"],
      summary: "Set the one RustDesk password for all boxes (at least 8 characters)",
      request: body(secretValueSchema),
      responses: { 200: json(rustdeskSettingsInfoSchema, "RustDesk settings"), ...errors },
    }),
    (c) => {
      agents.setRustdeskSharedPassword(c.req.valid("json").value, c.get("actor"));
      return c.json(rustdeskInfo(), 200);
    },
  );

  // ---- per project

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/projects/{id}/agents",
      tags: ["Agents"],
      summary: "The project's agents: defaults, changes and the result, with session names",
      request: { params: idParam },
      responses: { 200: json(projectAgentsSchema, "Agents"), ...errors },
    }),
    (c) => c.json(agents.project(c.req.valid("param").id), 200),
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/projects/{id}/agents",
      tags: ["Agents"],
      summary: "Replace the project's changes against the agent defaults (empty: all defaults)",
      request: { params: idParam, ...body(projectAgentsSetSchema) },
      responses: { 200: json(projectAgentsSchema, "Agents"), ...errors },
    }),
    (c) => {
      const { agents: a, browser } = c.req.valid("json");
      return c.json(agents.setProject(c.req.valid("param").id, a, browser, c.get("actor")), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/projects/{id}/secrets",
      tags: ["Agents"],
      summary: "Replace the declared secrets (values of removed ones are deleted)",
      request: { params: idParam, ...body(z.array(secretDeclSchema).max(50)) },
      responses: { 200: json(projectSchema, "Project"), ...errors },
    }),
    (c) => {
      const id = c.req.valid("param").id;
      const p = projects.setSecrets(id, c.req.valid("json"), c.get("actor"));
      links.pushConfig(id);
      return c.json(p, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/projects/{id}/secrets/{name}",
      tags: ["Agents"],
      summary: "Set a secret's value (stored encrypted; never returned)",
      request: { params: secretParam, ...body(secretValueSchema) },
      responses: { 200: json(projectSchema, "Project"), ...errors },
    }),
    (c) => {
      const { id, name } = c.req.valid("param");
      const p = projects.setSecretValue(id, name, c.req.valid("json").value, c.get("actor"));
      links.pushConfig(id);
      return c.json(p, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/api/v1/projects/{id}/secrets/{name}",
      tags: ["Agents"],
      summary: "Clear a secret's value",
      request: { params: secretParam },
      responses: { 200: json(projectSchema, "Project"), ...errors },
    }),
    (c) => {
      const { id, name } = c.req.valid("param");
      const p = projects.setSecretValue(id, name, null, c.get("actor"));
      links.pushConfig(id);
      return c.json(p, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/projects/{id}/desktop",
      tags: ["Agents"],
      summary: "Whether the box's desktop runs, and its RustDesk ID",
      request: { params: idParam },
      responses: { 200: json(desktopInfoSchema, "Desktop"), ...errors },
    }),
    (c) => {
      const id = c.req.valid("param").id;
      const p = projects.get(id);
      const info = links.info(id);
      return c.json(
        {
          enabled: p.desktop.enabled,
          running: info?.desktop ?? false,
          rustdesk: p.desktop.rustdesk
            ? (() => {
                const rd = agents.rustdesk();
                return {
                  mode: rd.mode,
                  id: rd.mode === "lan" ? null : (info?.rustdeskId ?? null),
                  server: rd.mode === "own" ? rd.idServer : null,
                  port: p.desktop.enabled ? s.boxes.rustdeskPort(id) : null,
                  sharedPassword: rd.password === "shared",
                };
              })()
            : null,
        },
        200,
      );
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/projects/{id}/desktop/password",
      tags: ["Agents"],
      summary: "The RustDesk password of the box (recorded in the audit log)",
      request: { params: idParam },
      responses: { 200: json(z.object({ password: z.string() }), "Password"), ...errors },
    }),
    (c) => {
      const id = c.req.valid("param").id;
      if (!projects.get(id).desktop.rustdesk) {
        throw new HttpError(409, "no_rustdesk", "RustDesk is off for this project");
      }
      record(s.db, c.get("actor"), "desktop.password", id);
      return c.json({ password: agents.rustdeskPassword(id) }, 200);
    },
  );

  const clipboardSchema = z.object({ text: z.string().max(1_000_000) }).meta({ id: "Clipboard" });
  const desktopOn = (id: string) => {
    if (!projects.get(id).desktop.enabled) {
      throw new HttpError(409, "no_desktop", "The desktop is off for this project");
    }
  };

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/projects/{id}/desktop/clipboard",
      tags: ["Agents"],
      summary: "The text on the clipboard of the box's desktop",
      request: { params: idParam },
      responses: { 200: json(clipboardSchema, "Clipboard"), ...errors },
    }),
    async (c) => {
      const id = c.req.valid("param").id;
      desktopOn(id);
      const r = await links.request<{ text: string }>(id, { op: "clipboard" });
      return c.json({ text: r.text }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/projects/{id}/desktop/clipboard",
      tags: ["Agents"],
      summary: "Puts text on the clipboard of the box's desktop (paste it there with Ctrl+V)",
      request: { params: idParam, ...body(clipboardSchema) },
      responses: { 200: json(clipboardSchema, "Clipboard"), ...errors },
    }),
    async (c) => {
      const id = c.req.valid("param").id;
      desktopOn(id);
      const r = await links.request<{ text: string }>(id, {
        op: "clipboard",
        text: c.req.valid("json").text,
      });
      record(s.db, c.get("actor"), "desktop.clipboard", id);
      return c.json({ text: r.text }, 200);
    },
  );

  // ---- sessions

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/sessions",
      tags: ["Sessions"],
      summary: "Agent sessions, most recent first",
      request: { query: z.object({ project: z.string().optional() }) },
      responses: { 200: json(z.array(sessionSchema), "Sessions"), ...errors },
    }),
    (c) =>
      c.json(
        sessions.list(c.req.valid("query").project).filter((x) => sees(c, x.project)),
        200,
      ),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/projects/{id}/sessions",
      tags: ["Sessions"],
      summary: "Add a session for an agent in /src or a repository",
      request: { params: idParam, ...body(sessionCreateSchema) },
      responses: { 201: json(sessionSchema, "Session"), ...errors },
    }),
    (c) => {
      const id = c.req.valid("param").id;
      const input = c.req.valid("json");
      const p = projects.get(id);
      if (input.cwd !== "/src" && !p.repos.some((r) => `/src/${r.name}` === input.cwd)) {
        throw new HttpError(400, "invalid", `${input.cwd} is not a folder of this project`);
      }
      if (input.model) agents.checkModel(input.agent, input.model);
      return c.json(sessions.create(id, input, c.get("actor")), 201);
    },
  );

  app.openapi(
    createRoute({
      method: "put",
      path: "/api/v1/sessions/{sid}/model",
      tags: ["Sessions"],
      summary:
        "Choose the session's model (one of AgentInfo.models; null: the agent settings' model). A running agent switches at once.",
      request: { params: sessionParam, ...body(sessionModelSchema) },
      responses: { 200: json(sessionSchema, "Session"), ...errors },
    }),
    (c) => {
      const { sid } = c.req.valid("param");
      const { model } = c.req.valid("json");
      if (model) agents.checkModel(sessions.get(sid).agent, model);
      return c.json(links.setModel(sid, model, c.get("actor")), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/sessions/{sid}",
      tags: ["Sessions"],
      summary: "One session",
      request: { params: sessionParam },
      responses: { 200: json(sessionSchema, "Session"), ...errors },
    }),
    (c) => c.json(sessions.get(c.req.valid("param").sid), 200),
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/api/v1/sessions/{sid}",
      tags: ["Sessions"],
      summary: "Delete a session and its history in agentbox (the agent's own files stay)",
      request: { params: sessionParam },
      responses: { 200: ok, ...errors },
    }),
    (c) => {
      const { sid } = c.req.valid("param");
      const r = sessions.row(sid);
      links.removed(r.projectId, sid);
      sessions.remove(sid, c.get("actor"));
      return c.json({ ok: true }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/sessions/{sid}/events",
      tags: ["Sessions"],
      summary: "What happened in a session, oldest first, after an event ID",
      request: {
        params: sessionParam,
        query: z.object({
          after: z.coerce.number().int().min(0).default(0),
          limit: z.coerce.number().int().min(1).max(2000).default(1000),
        }),
      },
      responses: { 200: json(z.array(sessionEventSchema), "Events"), ...errors },
    }),
    (c) => {
      const { after, limit } = c.req.valid("query");
      return c.json(sessions.events(c.req.valid("param").sid, after, limit), 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/sessions/{sid}/stream",
      tags: ["Sessions"],
      summary: "Server-sent events of one session: event, session and question",
      request: { params: sessionParam },
      responses: eventStream,
    }),
    (c) => {
      const { sid } = c.req.valid("param");
      sessions.row(sid);
      return sse(c.req.raw.signal, (send) =>
        hub.on(`session:${sid}`, (m: HubMessage) => {
          if (m.type === "event") send("event", m.event);
          else if (m.type === "session") send("session", m.session);
          else if (m.type === "question") send("question", m.question);
        }),
      ) as never;
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/stream",
      tags: ["Sessions"],
      summary:
        "Server-sent events whenever sessions, questions or a box's state change (to refresh lists)",
      responses: eventStream,
    }),
    (c) =>
      sse(c.req.raw.signal, (send) =>
        hub.on("all", (m) => {
          if (m.type === "changed") send("changed", { what: m.what });
        }),
      ) as never,
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/sessions/{sid}/prompt",
      tags: ["Sessions"],
      summary: "Send a message; it waits in a queue while the agent is working",
      request: { params: sessionParam, ...body(promptSchema) },
      responses: { 200: json(sessionSchema, "Session"), ...errors },
    }),
    (c) => {
      const { sid } = c.req.valid("param");
      links.prompt(sid, c.req.valid("json").text, c.get("actor"));
      return c.json(sessions.get(sid), 200);
    },
  );

  for (const [action, summary] of [
    ["cancel", "Stop the agent's current turn"],
    ["stop", "End the agent process; the next message starts it again"],
  ] as const) {
    app.openapi(
      createRoute({
        method: "post",
        path: `/api/v1/sessions/{sid}/${action}`,
        tags: ["Sessions"],
        summary,
        request: { params: sessionParam },
        responses: { 200: json(sessionSchema, "Session"), ...errors },
      }),
      (c) => {
        const { sid } = c.req.valid("param");
        if (action === "cancel") links.cancel(sid, c.get("actor"));
        else links.stop(sid, c.get("actor"));
        return c.json(sessions.get(sid), 200);
      },
    );
  }

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/sessions/{sid}/mode",
      tags: ["Sessions"],
      summary: "Open the session in the terminal (herdr) or take it back into the chat",
      request: { params: sessionParam, ...body(z.object({ mode: z.enum(["chat", "terminal"]) })) },
      responses: { 200: json(sessionSchema, "Session"), ...errors },
    }),
    (c) => {
      const { sid } = c.req.valid("param");
      links.mode(sid, c.req.valid("json").mode, c.get("actor"));
      return c.json(sessions.get(sid), 200);
    },
  );

  // ---- questions

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/questions",
      tags: ["Questions"],
      summary: "Questions from agents, newest first",
      request: {
        query: z.object({
          state: z.enum(["open", "answered", "cancelled"]).optional(),
          project: z.string().optional(),
          session: z.string().optional(),
        }),
      },
      responses: { 200: json(z.array(questionSchema), "Questions"), ...errors },
    }),
    (c) =>
      c.json(
        questions.list(c.req.valid("query")).filter((q) => sees(c, q.project)),
        200,
      ),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/questions/{qid}/answer",
      tags: ["Questions"],
      summary: "Answer a question; the answer records who gave it",
      request: { params: questionParam, ...body(answerSchema) },
      responses: { 200: json(questionSchema, "Question"), ...errors },
    }),
    (c) => {
      const { qid } = c.req.valid("param");
      const answer = c.req.valid("json");
      const a = c.get("access");
      if (a.kind === "token") {
        // Enforced here, not left to the token holder: the token's right, narrowed by the project.
        const q = questions.get(qid);
        if (q.needsHuman) throw forbidden("This question needs a human; tokens can't answer it");
        const may = s.tokens.answersIn(a.token, q.project);
        if (may === "none")
          throw forbidden(`The token ${a.token.name} may not answer in ${q.project}`);
        if (may === "options" && (answer.option === undefined || answer.text)) {
          throw forbidden(`The token ${a.token.name} may only pick one of the offered options`);
        }
      }
      return c.json(questions.answer(qid, answer, c.get("actor")), 200);
    },
  );

  // ---- push

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/push",
      tags: ["Notifications"],
      summary: "The server's public key for web push, and how many browsers subscribed",
      responses: {
        200: json(z.object({ publicKey: z.string(), subscriptions: z.number() }), "Push"),
        ...errors,
      },
    }),
    (c) => c.json({ publicKey: push.publicKey(), subscriptions: push.count() }, 200),
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/push/subscriptions",
      tags: ["Notifications"],
      summary: "Turn on notifications for this browser (a known one keeps its choices)",
      request: body(pushSubscriptionSchema),
      responses: { 200: json(pushDeviceSchema, "The device"), ...errors },
    }),
    (c) =>
      c.json(
        push.subscribe(c.req.valid("json"), c.req.header("user-agent") ?? null, c.get("actor")),
        200,
      ),
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/push/devices",
      tags: ["Notifications"],
      summary: "Devices that get notifications, and which events each one wants",
      responses: { 200: json(z.array(pushDeviceSchema), "Devices"), ...errors },
    }),
    (c) => c.json(push.devices(), 200),
  );

  const deviceParams = z.object({ id: z.string().regex(/^[0-9a-f]{16}$/) });

  app.openapi(
    createRoute({
      method: "patch",
      path: "/api/v1/push/devices/{id}",
      tags: ["Notifications"],
      summary: "Choose a device's events, or notifications without text",
      request: { params: deviceParams, ...body(pushDevicePatchSchema) },
      responses: { 200: json(pushDeviceSchema, "The device"), ...errors },
    }),
    (c) =>
      c.json(push.updateDevice(c.req.valid("param").id, c.req.valid("json"), c.get("actor")), 200),
  );

  app.openapi(
    createRoute({
      method: "delete",
      path: "/api/v1/push/devices/{id}",
      tags: ["Notifications"],
      summary: "Stop notifications to a device",
      request: { params: deviceParams },
      responses: { 200: ok, ...errors },
    }),
    (c) => {
      push.removeDevice(c.req.valid("param").id, c.get("actor"));
      return c.json({ ok: true }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/push/unsubscribe",
      tags: ["Notifications"],
      summary: "Turn off notifications for a browser",
      request: body(z.object({ endpoint: z.string().max(2000) })),
      responses: { 200: ok, ...errors },
    }),
    (c) => {
      push.unsubscribe(c.req.valid("json").endpoint, c.get("actor"));
      return c.json({ ok: true }, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/push/test",
      tags: ["Notifications"],
      summary: "Send a test notification to every subscribed browser",
      responses: { 200: json(z.object({ sent: z.number() }), "Sent"), ...errors },
    }),
    async (c) => {
      const sent = await push.send(
        {
          event: "question",
          project: "agentbox",
          title: "agentbox",
          body: "Notifications work on this device.",
          url: "/settings",
          tag: "test",
        },
        { everyDevice: true },
      );
      return c.json({ sent }, 200);
    },
  );

  // ---- box API: ask_user

  const boxProject = (c: { get(k: "boxProject"): string | null }) => {
    const p = c.get("boxProject");
    if (!p) throw new HttpError(401, "unauthorized", "Box token required");
    return p;
  };

  app.openapi(
    createRoute({
      method: "post",
      path: "/api/v1/box/questions",
      tags: ["Box API"],
      summary: "For agents in a box: ask the user (ask_user)",
      request: body(askSchema),
      responses: { 200: json(questionSchema, "Question"), ...errors },
    }),
    (c) => {
      const project = boxProject(c);
      const input = c.req.valid("json");
      let session: string | null = null;
      if (input.session) {
        try {
          if (sessions.row(input.session).projectId === project) session = input.session;
        } catch {
          // unknown session: ask without one
        }
      }
      const q = questions.ask(project, {
        session,
        kind: "ask",
        blocking: input.blocking,
        text: input.text,
        options: (input.options ?? []).map((label, i) => ({
          id: String(i + 1),
          label,
          kind: null,
        })),
        allowText: true,
        needsHuman: input.needsHuman,
      });
      return c.json(q, 200);
    },
  );

  app.openapi(
    createRoute({
      method: "get",
      path: "/api/v1/box/questions/{qid}",
      tags: ["Box API"],
      summary: "For agents in a box: a question, waiting up to `wait` seconds for the answer",
      request: {
        params: questionParam,
        query: z.object({ wait: z.coerce.number().int().min(0).max(55).default(0) }),
      },
      responses: { 200: json(questionSchema, "Question"), ...errors },
    }),
    async (c) => {
      const project = boxProject(c);
      const { qid } = c.req.valid("param");
      const q = questions.get(qid);
      if (q.project !== project) throw new HttpError(404, "not_found", "Question not found");
      const { wait } = c.req.valid("query");
      return c.json(wait ? await questions.wait(qid, wait * 1000) : q, 200);
    },
  );
}
