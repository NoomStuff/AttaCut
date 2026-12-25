import type { SavedSession } from "./editing";
import { sameCrop } from "./crop";

export const projectExtension = "attacut";
/** Three-letter fallback for systems that restrict extensions; spells out AttaCut's initials. */
const projectFallbackExtension = "atc";
export const projectExtensions = [projectExtension, projectFallbackExtension];
export const isProjectPath = (path: string): boolean => projectExtensions.some((extension) => path.toLowerCase().endsWith(`.${extension}`));
export function projectHasChanges(session: SavedSession): boolean {
   if (!session.project) return false;
   const saved = session.project.savedClips;
   return (
      !sameCrop(session.crop, session.project.savedCrop) ||
      session.clips.length !== saved.length ||
      session.clips.some((clip, index) => {
         const previous = saved[index]!;
         return clip.id !== previous.id || clip.start !== previous.start || clip.end !== previous.end || clip.color !== previous.color;
      })
   );
}

export function discardProjectChanges(session: SavedSession): SavedSession {
   if (!session.project) return session;
   const { savedClips: clips, savedCrop: crop } = session.project;
   return { ...session, clips, crop, selectedId: clips[0]?.id ?? null, past: [], future: [] };
}
