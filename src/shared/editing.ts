import { z } from "zod";
import { clipLimit, undoLimit } from "./defaults";
export const clipSchema = z
   .object({
      id: z.string().min(1),
      start: z.number().finite().nonnegative(),
      end: z.number().finite().positive(),
      color: z.number().int().nonnegative(),
   })
   .refine((clip) => clip.end > clip.start, "A clip must have a positive duration.");
export type Clip = z.infer<typeof clipSchema>;

const savedDocumentShape = {
   clips: z.array(clipSchema).max(clipLimit),
   selectedId: z.string().nullable(),
};
const savedDocumentInvariant = (document: { clips: Clip[]; selectedId: string | null }): boolean =>
   new Set(document.clips.map((clip) => clip.id)).size === document.clips.length &&
   document.clips.every((clip, index) => index === 0 || clip.start >= document.clips[index - 1]!.end) &&
   (document.selectedId === null || document.clips.some((clip) => clip.id === document.selectedId));
export const savedDocumentSchema = z.object(savedDocumentShape).refine(savedDocumentInvariant, "Saved clips are inconsistent.");
export type SavedDocument = z.infer<typeof savedDocumentSchema>;
/** Where the editor was looking: the playhead, and the timeline's visible span once it has drawn one. */
export const sessionViewSchema = z.object({
   time: z.number().finite().nonnegative(),
   start: z.number().finite().nonnegative().optional(),
   length: z.number().finite().positive().optional(),
});
export type SessionView = z.infer<typeof sessionViewSchema>;
export const savedSessionSnapshotSchema = z
   .object({
      path: z.string(),
      size: z.number(),
      modified: z.number(),
      /** The source's length, so a loading editor can lay the cuts out before the probe returns. */
      duration: z.number().finite().positive().optional(),
      ...savedDocumentShape,
      view: sessionViewSchema.optional(),
      project: z
         .object({
            path: z.string().min(1),
            savedClips: z
               .array(clipSchema)
               .max(clipLimit)
               .refine((clips) => savedDocumentInvariant({ clips, selectedId: null }), "Saved project clips are inconsistent."),
         })
         .optional(),
   })
   .refine(savedDocumentInvariant, "Saved clips are inconsistent.");
export const savedSessionSchema = savedSessionSnapshotSchema.safeExtend({
   past: z.array(savedDocumentSchema).max(undoLimit).default([]),
   future: z.array(savedDocumentSchema).max(undoLimit).default([]),
});
export type SavedSession = z.infer<typeof savedSessionSchema>;
/** What a project file says about its timeline, read without opening its video. */
export interface ProjectOutline {
   clips: Clip[];
   selectedId: string | null;
   /** Null for projects saved before the length was recorded. */
   duration: number | null;
}
