import type { SetupStep } from "@agentbox/shared";

export interface StepRun {
  label: string;
  /** False or a throw: the step failed. What it logged last goes with it. */
  run: (log: (m: string) => void) => Promise<boolean>;
}

/**
 * Runs the steps one after another and reports the whole list on every change: all pending first,
 * then each running and done or failed (with the last line it logged).
 */
export async function runSteps(
  steps: StepRun[],
  report: (steps: SetupStep[]) => void,
  log: (m: string) => void,
): Promise<SetupStep[]> {
  let list: SetupStep[] = steps.map((s) => ({ label: s.label, state: "pending", detail: null }));
  const set = (i: number, state: SetupStep["state"], detail: string | null = null) => {
    list = list.map((s, j) => (j === i ? { ...s, state, detail } : s));
    report(list);
  };
  report(list);
  for (const [i, step] of steps.entries()) {
    set(i, "running");
    let last: string | null = null;
    const stepLog = (m: string) => {
      last = m;
      log(m);
    };
    let ok = false;
    try {
      ok = await step.run(stepLog);
    } catch (e) {
      stepLog(`${step.label}: ${(e as Error).message}`);
    }
    set(i, ok ? "done" : "failed", ok ? null : last);
  }
  return list;
}
