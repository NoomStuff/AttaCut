import { describe, expect, it } from "vitest";
import { commandForBinding, bindingFromEvent, displayBinding } from "./commands";

describe("multiple command bindings", () => {
   it("separates displayed keys with spaces but keeps a bound plus sign", () => {
      expect(displayBinding("Mod+Shift+S", false)).toBe("Ctrl Shift S");
      expect(displayBinding("Mod++", false)).toBe("Ctrl +");
      expect(displayBinding("+", false)).toBe("+");
   });
   it("keeps shortcuts usable with the chosen held modifier without overriding explicit or standard bindings", () => {
      expect(commandForBinding("Shift+S", {}, "Shift")).toBe("split");
      expect(commandForBinding("Shift+.", {}, "Shift")).toBe("nextKeyframe");
      expect(commandForBinding("Mod+S", {}, "Mod")).toBe("saveProject");
      expect(commandForBinding("Mod+Shift+S", {})).toBe("saveProjectAs");
      expect(commandForBinding("Mod+Z", {}, "Mod")).toBe("undo");
      expect(commandForBinding("Ctrl+S", {}, "Ctrl")).toBe("split");
      expect(commandForBinding("Mod+C", {}, "Mod")).toBeUndefined();
      expect(commandForBinding("Shift+S", { delete: ["Shift+S"] }, "Shift")).toBe("delete");
      expect(commandForBinding("Alt+S", {}, false)).toBeUndefined();
   });
   it("recognizes shifted frame keys even when the keyboard emits angle brackets", () => {
      for (const [key, code, expected] of [
         ["<", "Comma", "previousKeyframe"],
         [">", "Period", "nextKeyframe"],
      ] as const) {
         const binding = bindingFromEvent({ key, code, shiftKey: true } as KeyboardEvent, false);
         expect(commandForBinding(binding, {})).toBe(expected);
      }
      expect(commandForBinding("Alt+ArrowRight", {})).toBe("nextKeyframe");
      expect(commandForBinding("Mod+ArrowRight", {})).toBe("next");
   });
});
