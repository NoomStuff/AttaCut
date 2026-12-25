import { readFile, stat, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { legacySessionSchema, storedSessionSchema } from "../shared/session-storage";
import { encodeSession } from "../shared/session-codec";
import type { MediaSource, SavedSession } from "../shared/types";
import { protectSource, publishOutput } from "./media/publish";
import { samePath } from "./files";
import { withTemporaryOutput } from "./media/transaction";

// Project files are validated here, so renderer helpers skip validation.
const projectShape = {
   format: z.literal("AttaCut"),
   relativeSource: z.string().min(1).nullable(),
};
const projectFileSchema = z.union([
   z.object({ ...projectShape, version: z.literal(1), session: legacySessionSchema }),
   // Version 3 is a cropped project. Versions of AttaCut without cropping refuse it, where they would otherwise drop the crop.
   z.object({ ...projectShape, version: z.literal([2, 3]), session: storedSessionSchema }),
]);
export type ProjectFile = z.infer<typeof projectFileSchema>;

// Legacy projects can contain full undo snapshots; keep them readable during migration.
const maxProjectBytes = 128 * 1024 * 1024;

export async function readProject(path: string): Promise<ProjectFile> {
   if ((await stat(path)).size > maxProjectBytes) throw new Error("This project file is too large to open.");
   const text = await readFile(path, "utf8");
   let value: unknown;
   try {
      value = JSON.parse(text);
   } catch {
      throw new Error("This project file is damaged or incomplete.");
   }
   if (
      typeof value === "object" &&
      value !== null &&
      "format" in value &&
      value.format === "AttaCut" &&
      "version" in value &&
      ![1, 2, 3].includes(value.version as number)
   )
      throw new Error("This project was saved with a different project format. Update AttaCut to open it.");
   const result = projectFileSchema.safeParse(value);
   if (!result.success) throw new Error("This file is not a valid AttaCut project.");
   return result.data;
}

export function projectSourcePaths(path: string, project: ProjectFile): string[] {
   return [
      ...new Set([
         ...(project.relativeSource && !isAbsolute(project.relativeSource) ? [resolve(dirname(path), project.relativeSource)] : []),
         ...(isAbsolute(project.session.path) ? [project.session.path] : []),
      ]),
   ];
}

export function validateProjectSource(session: SavedSession, source: Pick<MediaSource, "size" | "modified"> & { duration?: number }): void {
   if (session.size !== source.size || session.modified !== source.modified)
      throw new Error("The original video has changed. Locate the unchanged original to open this project with its saved clips.");
   const duration = source.duration;
   if (duration !== undefined && [session, ...session.past, ...session.future].some((document) => document.clips.some((clip) => clip.end > duration)))
      throw new Error("This project's clips extend past the end of the video. The saved clips were kept in the project file.");
}

export async function writeProject(path: string, session: SavedSession): Promise<SavedSession> {
   const saved = { ...session };
   delete saved.project;
   const document = {
      format: "AttaCut",
      version: [session, ...session.past, ...session.future].some((document) => document.crop) ? 3 : 2,
      relativeSource: relativeSource(path, session.path),
      session: encodeSession(saved),
   };
   projectFileSchema.parse(document);
   const text = `${JSON.stringify(document, null, 2)}\n`;
   if (Buffer.byteLength(text) > maxProjectBytes) throw new Error("This project file is too large to save.");
   if (samePath(path, session.path)) throw new Error("A project file cannot replace the source video. Choose a different filename.");
   await protectSource(session.path, path);
   await withTemporaryOutput(dirname(path), ".attacut-project-", async (directory) => {
      const temporary = join(directory, "project.json");
      await writeFile(temporary, text);
      await publishOutput(temporary, path, true, session.path);
   });
   return { ...session, project: { path: resolve(path), savedClips: session.clips, savedCrop: session.crop } };
}

export async function updateProjectSource(path: string, project: ProjectFile, sourcePath: string): Promise<void> {
   if (project.session.path !== sourcePath || project.relativeSource !== relativeSource(path, sourcePath))
      await writeProject(path, { ...project.session, path: sourcePath });
}

/** The source path relative to the project, with portable separators, or null across volumes. */
function relativeSource(projectPath: string, sourcePath: string): string | null {
   const path = relative(dirname(projectPath), sourcePath);
   return path && !isAbsolute(path) ? path.replaceAll("\\", "/") : null;
}
