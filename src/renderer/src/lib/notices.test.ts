import { expect, it } from "vitest";
import { faFolderOpen } from "@fortawesome/free-solid-svg-icons";
import { addNotice, noticeLifetime } from "./notices";
import type { Notice, ShownNotice } from "./notices";

let id = 0;
const shown = (notice: Partial<Notice>): ShownNotice => ({ id: ++id, text: `notice ${id}`, tone: "error", ...notice });

it("lets passing notices expire but keeps failed saves and offered fixes up", () => {
   expect(noticeLifetime(shown({ tone: "info" }))).toBeLessThan(noticeLifetime(shown({ tone: "error" }))!);
   expect(noticeLifetime(shown({ sticky: true }))).toBeNull();
   expect(noticeLifetime(shown({ tone: "warning", action: { label: "Locate", icon: faFolderOpen, run: () => {} } }))).toBeNull();
});

it("returns to a lasting notice after a passing one, without stacking repeats", () => {
   const save = shown({ key: "save", sticky: true });
   const passing = shown({});
   const later = shown({ tone: "info" });
   const list = [passing, later].reduce(addNotice, [save]);
   expect(list).toEqual([save, later]);
   const again = shown({ key: "save", sticky: true });
   expect(addNotice(list, again)).toEqual([again]);
});
