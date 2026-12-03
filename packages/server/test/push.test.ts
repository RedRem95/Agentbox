import { describe, expect, test } from "bun:test";
import type { Question } from "@agentbox/shared";
import { notificationActions } from "../src/app.ts";
import { deviceName, privateBody } from "../src/push.ts";

const question = (kind: Question["kind"], options: Question["options"]): Question => ({
  id: 1,
  project: "demo",
  session: null,
  sessionName: null,
  agent: null,
  kind,
  blocking: true,
  text: "?",
  detail: null,
  options,
  allowText: false,
  needsHuman: false,
  state: "open",
  answer: null,
  answeredBy: null,
  createdAt: "",
  answeredAt: null,
});

describe("push", () => {
  test("permission buttons: allow once and reject first", () => {
    const q = question("permission", [
      { id: "a", label: "Always allow", kind: "allow_always" },
      { id: "o", label: "Allow", kind: "allow_once" },
      { id: "r", label: "Reject", kind: "reject_once" },
    ]);
    expect(notificationActions(q).map((a) => a.option)).toEqual(["o", "r", "a"]);
    const ask = question("ask", [
      { id: "1", label: "One", kind: null },
      { id: "2", label: "Two", kind: null },
    ]);
    expect(notificationActions(ask).map((a) => a.title)).toEqual(["One", "Two"]);
  });

  test("device names and the text of private notifications", () => {
    expect(
      deviceName(
        "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Mobile Safari/537.36",
      ),
    ).toBe("Chrome on Android");
    expect(
      deviceName(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1",
      ),
    ).toBe("Safari on iOS");
    expect(deviceName(null)).toBe("Unknown device");
    const msg = { project: "Mosaicast", title: "t", body: "b", url: "/" };
    expect(privateBody({ ...msg, event: "question" })).toBe("Mosaicast needs you");
    expect(privateBody({ ...msg, event: "pr_merged" })).toBe(
      "Mosaicast: a pull request was merged",
    );
  });
});
