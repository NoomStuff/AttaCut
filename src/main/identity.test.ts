import { expect, it, vi } from "vitest";
import { app } from "electron";
import { modelId } from "./identity.ts";

vi.mock("electron", () => ({ app: { isPackaged: true } }));

it("keeps dev runs away from the installed app's icon and jump list", () => {
   expect(modelId()).toBe("dev.attacut.app");
   Object.assign(app, { isPackaged: false });
   expect(modelId()).not.toBe("dev.attacut.app");
});
