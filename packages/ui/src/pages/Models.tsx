import type { AgentId, AgentModel, Session } from "@agentbox/shared";
import { useQuery } from "@tanstack/react-query";
import { api } from "../api.ts";

/** The models an agent offers, as the boxes reported them (empty until one did). */
export function useAgentModels(agent: AgentId | string | null | undefined): AgentModel[] {
  const info = useQuery({ queryKey: ["agents"], queryFn: api.agents, staleTime: 60_000 });
  return info.data?.find((a) => a.id === agent)?.models ?? [];
}

/** A model's name, from the reported list; the ID if the agent didn't name it. */
export function modelName(models: AgentModel[], id: string | null | undefined): string | null {
  if (!id) return null;
  return models.find((m) => m.id === id)?.name ?? id;
}

/** The model a session runs with, or the one it will start with. */
export function sessionModel(s: Session, models: AgentModel[]): string | null {
  return s.currentModel?.name ?? modelName(models, s.model);
}

/**
 * A model picker for one agent. Empty value: the default (the agent settings' model, or the
 * agent's own). Without reported models it says so and offers only the default.
 */
export function ModelSelect({
  id,
  agent,
  value,
  onChange,
  defaultLabel = "Default",
  disabled,
  className = "input",
}: {
  id?: string;
  agent: AgentId | string;
  value: string | null;
  onChange: (model: string | null) => void;
  defaultLabel?: string;
  disabled?: boolean;
  className?: string;
}) {
  const models = useAgentModels(agent);
  const known = value === null || models.some((m) => m.id === value);
  return (
    <select
      id={id}
      className={className}
      value={value ?? ""}
      disabled={disabled}
      onChange={(e) => onChange(e.target.value || null)}
    >
      <option value="">{defaultLabel}</option>
      {models.map((m) => (
        <option key={m.id} value={m.id}>
          {m.name}
        </option>
      ))}
      {!known && value && <option value={value}>{value}</option>}
    </select>
  );
}

/** For hints under a model picker: what "default" means while no box has reported models yet. */
export function modelHint(models: AgentModel[]): string | undefined {
  return models.length ? undefined : "The agent's models show up here once it has run in a box.";
}

/** "Claude Code · Opus 5.5" for a task (or "Claude Code" when it runs the default model). */
export function useTaskLabel(): (t: { agent: string; model: string | null }) => string {
  const info = useQuery({ queryKey: ["agents"], queryFn: api.agents, staleTime: 60_000 });
  return (t) => {
    const a = info.data?.find((x) => x.id === t.agent);
    const name = a?.name ?? t.agent;
    return t.model ? `${name} · ${modelName(a?.models ?? [], t.model)}` : name;
  };
}
