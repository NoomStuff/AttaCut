import { expect, it } from "vitest";
import { faFolderOpen } from "@fortawesome/free-solid-svg-icons";
import { addNotice, noticeLifetime } from "./notices";
import type { Notice, ShownNotice } from "./notices";

let id = 0;
const shown = (notice: Partial<Notice>): ShownNotice => ({ id: ++id, text: `notice ${id}`, tone: "error", ...notice });

it("lets only confirmations leave by themselves", () => {
   expect(noticeLifetime(shown({ tone: "info" }))).toBeGreaterThan(0);
   expect(noticeLifetime(shown({ tone: "info", action: { label: "Show", icon: faFolderOpen, run: () => {} } }))).toBeNull();
   expect(noticeLifetime(shown({ tone: "info", passing: true, action: { label: "Show", icon: faFolderOpen, run: () => {} } }))).toBeGreaterThan(0);
   expect(noticeLifetime(shown({ tone: "warning" }))).toBeNull();
   expect(noticeLifetime(shown({ tone: "error" }))).toBeNull();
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
