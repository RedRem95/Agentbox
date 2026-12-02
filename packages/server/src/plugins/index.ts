import { type HelperPlugin, parseHelperPlugin } from "@agentbox/shared";
import androidEmulator from "./android-emulator.yaml" with { type: "text" };
import playwright from "./playwright.yaml" with { type: "text" };
import postgres from "./postgres.yaml" with { type: "text" };

/** Helper plugins that ship with agentbox. A user copy of the same name wins. */
export const BUILTIN_PLUGINS: { yaml: string; plugin: HelperPlugin }[] = [
  androidEmulator,
  playwright,
  postgres,
].map((yaml) => ({ yaml, plugin: parseHelperPlugin(yaml) }));
