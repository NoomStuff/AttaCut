import { z } from "zod";
import { sessionViewSchema } from "./editing";

export const recentFileSchema = z.object({
   path: z.string().min(1),
   name: z.string(),
   directory: z.string(),
   /** Source duration in seconds when it was last opened. */
   duration: z.number().nonnegative(),
   kind: z.enum(["video", "project"]),
   /** A video's cuts and undo history when it was last left, in the compact session format. Projects keep theirs in the project file. */
   session: z.unknown().optional(),
   /** Where a project was last looked at. Its file only learns that when it is saved. */
   view: sessionViewSchema.optional(),
});
export type RecentFile = z.infer<typeof recentFileSchema>;
/** A recent entry as the UI sees it: a moved or deleted file stays listed but cannot open. */
export type RecentEntry = Omit<RecentFile, "session" | "view"> & { missing: boolean };
export const recentFileLimit = 10;
