import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { expect, it } from "vitest";
import { endCardRules } from "./end-card";

/** The code behind each number. Old ones stay, so a number is never used twice. */
const rules: Record<number, string> = {
   1: "7a57d9fbe257570a",
};

it("looks at every file again after the detection changed", async () => {
   const [detection, engine] = await Promise.all(["src/main/media/end-card.ts", "native/src/detect.c"].map((path) => readFile(path, "utf8")));
   const tail = /static void scan_tail\([\s\S]*?\n}/.exec(engine!.replaceAll("\r\n", "\n"))![0];
   const code = (detection! + tail).replace(/\/\*[\s\S]*?\*\/|\/\/.*/g, "").replace(/\s+/g, "");
   const fingerprint = createHash("sha256").update(code).digest("hex").slice(0, 16);
   expect(rules[endCardRules], `The detection changed. Raise endCardRules in end-card.ts and add its new fingerprint to this test.`).toBe(fingerprint);
});
