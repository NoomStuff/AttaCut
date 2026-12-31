import { audioStreams } from "../../../shared/media";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { approvalFor, needsApproval } from "../../../shared/export-policy";
import { applyNamePattern, duplicateNames, filenameError, filenameWarning, normalizeFilename } from "../../../shared/filename";
import { containerChoices, exportExtensionFor } from "../../../shared/export-format";
import type { ContainerChoice } from "../../../shared/export-format";
import type { Clip, EndCardPlan, ExportJob, ExportPlan, CutReport, MediaSource, MediaStream, Preferences } from "../../../shared/types";
import { chosenDirectory, rememberDirectory } from "./directories";
import { errorText, isCancellation } from "../lib/errors";
import { rememberAudioSelection, resolveAudioSelection } from "../playback/audioSelection";

/** Patterns typed in the export panel. They name this export only, and null follows the one from settings. */
type NamePatterns = Record<Preferences["exportMode"], string | null>;

export interface ExportDraft {
   sourceId: string;
   directory: string;
   mode: Preferences["exportMode"];
   audioTracks: number[];
   excludedStreams: number[];
   name: string;
   nameAltered: boolean;
   patterns: NamePatterns;
   rows: { clipId: string; included: boolean; name: string; altered: boolean; container?: ContainerChoice }[];
}

export interface ExportOptions {
   source: MediaSource;
   draft: ExportDraft | null;
   onDraft: (draft: ExportDraft) => void;
   clips: Clip[];
   preferences: Preferences;
   onPreferences: (value: Preferences | ((current: Preferences) => Preferences)) => void;
   onClose: () => void;
   onStarted: (job: ExportJob) => void;
   onBeforeSourceReplace: () => Promise<void>;
   onSourceReplaceStartFailed: () => void;
}

/** Streams besides the picture and audio that an export can leave out. */
function optionalStreams(source: MediaSource): MediaStream[] {
   return source.streams.filter(
      (stream) => (["subtitle", "data", "attachment"].includes(stream.type) && !stream.chapterTrack) || (stream.type === "video" && stream.attachedPicture)
   );
}

interface RowState {
   included: boolean;
   /** Null follows the name template. A string, even empty while typing, is the user's own name. */
   name: string | null;
   /** A format picked for this clip alone. Omitted follows the format for all clips. */
   container?: ContainerChoice;
}

export function useExport({
   source,
   draft,
   onDraft,
   clips,
   preferences,
   onPreferences,
   onClose,
   onStarted,
   onBeforeSourceReplace,
   onSourceReplaceStartFailed,
}: ExportOptions) {
   const saved = draft?.sourceId === source.id ? draft : null;
   const sourceAudio = audioStreams(source);
   const [directory, setDirectory] = useState(saved?.directory ?? (preferences.outputDirectory || source.directory));
   const [audioTracks, updateAudioTracks] = useState(saved?.audioTracks ?? resolveAudioSelection(sourceAudio, preferences.exportAudio, true));
   const setAudioTracks = (selected: number[]) => {
      updateAudioTracks(selected);
      onPreferences((current) => ({ ...current, exportAudio: rememberAudioSelection(sourceAudio, selected, true) }));
   };
   const otherStreams = optionalStreams(source);
   const [excludedStreams, setExcludedStreams] = useState<number[]>(
      () => saved?.excludedStreams.filter((index) => otherStreams.some((stream) => stream.index === index)) ?? []
   );
   // The automatic container is already the first choice, so it is not listed twice.
   const choices = useMemo(() => containerChoices(source).filter((value) => value !== source.exportExtension), [source]);
   // A remembered container this video cannot use falls back to automatic, without changing the preference.
   const container: ContainerChoice =
      preferences.exportContainer !== "auto" && choices.includes(preferences.exportContainer) ? preferences.exportContainer : "auto";
   const usable = useCallback(
      (value: ContainerChoice | undefined): value is ContainerChoice => value === "auto" || (!!value && choices.includes(value)),
      [choices]
   );
   const lossless = preferences.exportLossless;
   const setLossless = (value: boolean) => onPreferences((current) => ({ ...current, exportLossless: value }));
   const clipChapters = preferences.exportClipChapters;
   const setClipChapters = (value: boolean) => onPreferences((current) => ({ ...current, exportClipChapters: value }));
   const advanced = preferences.exportAdvanced;
   const setAdvanced = (value: boolean) => onPreferences((current) => ({ ...current, exportAdvanced: value }));
   const [mode, setMode] = useState<Preferences["exportMode"]>(clips.length === 1 ? "combined" : (saved?.mode ?? preferences.exportMode));
   const singleTarget = clips.length <= 1;
   const effectiveMode = singleTarget ? "combined" : mode;
   const unchanged = audioTracks.length === sourceAudio.length && !excludedStreams.length;
   const sourceStem = source.name.slice(0, -source.extension.length);
   // The patterns from settings are defaults: every output name follows its template until
   // it is edited by hand, and clearing a field hands the name back to the template. So a
   // template change in settings reaches every name that was never touched.
   const [openedAt] = useState(() => new Date());
   const [patterns, setPatterns] = useState<NamePatterns>(saved?.patterns ?? { combined: null, separate: null });
   const combinedPattern = patterns.combined ?? preferences.combinedNamePattern;
   const clipPattern = patterns.separate ?? preferences.clipNamePattern;
   const setCombinedPattern = (combined: string | null) => setPatterns((current) => ({ ...current, combined }));
   const setClipPattern = (separate: string | null) => setPatterns((current) => ({ ...current, separate }));
   const patternDefaults = { source: sourceStem, total: source.duration, date: openedAt };
   const generatedCombined = (count = 1) =>
      applyNamePattern(combinedPattern, {
         ...patternDefaults,
         index: 0,
         count,
         start: Math.min(...clips.map((clip) => clip.start)),
         end: Math.max(...clips.map((clip) => clip.end)),
      });
   const [combinedName, setCombinedNameState] = useState<string | null>(saved?.nameAltered && saved.name ? saved.name : null);
   const name = combinedName ?? generatedCombined();
   const nameAltered = combinedName !== null && combinedName.trim() !== "";
   const [rowStates, setRowStates] = useState<Record<string, RowState>>(() =>
      Object.fromEntries(
         (saved?.rows ?? []).map((row) => [
            row.clipId,
            { included: row.included, name: row.altered && row.name ? row.name : null, ...(row.container ? { container: row.container } : {}) },
         ])
      )
   );
   const rows = useMemo(
      () =>
         clips.map((clip, index) => {
            const state = rowStates[clip.id];
            return {
               clip,
               included: state?.included ?? true,
               container: usable(state?.container) ? state.container : container,
               ownContainer: usable(state?.container),
               altered: state?.name !== null && state?.name !== undefined && state.name.trim() !== "",
               name:
                  state?.name ??
                  applyNamePattern(clipPattern, {
                     source: sourceStem,
                     total: source.duration,
                     date: openedAt,
                     index,
                     count: clips.length,
                     start: clip.start,
                     end: clip.end,
                  }),
            };
         }),
      [clips, rowStates, usable, container, clipPattern, sourceStem, source.duration, openedAt]
   );
   const updateRow = (id: string, change: Partial<RowState>) =>
      setRowStates((current) => ({
         ...current,
         [id]: { ...current[id], included: current[id]?.included ?? true, name: current[id]?.name ?? null, ...change },
      }));
   // The format for all clips also resets any clip that had its own.
   const setContainer = (value: ContainerChoice) => {
      onPreferences((current) => ({ ...current, exportContainer: value }));
      setRowStates((current) => Object.fromEntries(Object.entries(current).map(([id, state]) => [id, { included: state.included, name: state.name }])));
   };
   // Picking the shared format for one clip hands it back to the format for all clips.
   const setRowContainer = (index: number, value: ContainerChoice) => {
      const id = rows[index]!.clip.id;
      setRowStates((current) => {
         const state = { included: current[id]?.included ?? true, name: current[id]?.name ?? null };
         return { ...current, [id]: value === container ? state : { ...state, container: value } };
      });
   };
   const setIncluded = (index: number, included: boolean) => updateRow(rows[index]!.clip.id, { included });
   // An emptied field stays empty while typing (clearing to retype must not snap back);
   // leaving the field empty is what hands the name to the template, on blur.
   const setRowName = (index: number, value: string) => updateRow(rows[index]!.clip.id, { name: value });
   const setCombinedName = (value: string) => setCombinedNameState(value);
   useEffect(() => {
      onDraft({
         sourceId: source.id,
         directory,
         mode: clips.length === 1 ? preferences.exportMode : mode,
         audioTracks,
         excludedStreams,
         name,
         nameAltered,
         patterns,
         rows: rows.map(({ clip, included, name, altered, container: format, ownContainer }) => ({
            clipId: clip.id,
            included,
            name,
            altered,
            ...(ownContainer ? { container: format } : {}),
         })),
      });
   }, [source.id, directory, mode, clips.length, preferences.exportMode, audioTracks, excludedStreams, name, nameAltered, patterns, rows, onDraft]);
   // A single clip requires combined mode but must not overwrite the multi-clip preference.
   useEffect(() => {
      if (!singleTarget) onPreferences((current) => (current.exportMode === mode ? current : { ...current, exportMode: mode }));
   }, [singleTarget, mode, onPreferences]);
   const [confirmation, setConfirmation] = useState<ExportPlan | null>(null);
   // On blur an empty field hands the name back to its template, and the field shows the
   // name as it will be written, without the spaces and trailing dots export drops anyway.
   // Anything visible that is invalid stays until the user corrects it.
   const normalizeName = (index?: number) => {
      if (index === undefined) {
         if (name.trim() === "") setCombinedNameState(null);
         else if (combinedName !== null && normalizeFilename(name) !== name) setCombinedNameState(normalizeFilename(name) || name);
         return;
      }
      const row = rows[index];
      if (!row) return;
      if (row.name.trim() === "") updateRow(row.clip.id, { name: null });
      else if (row.altered && normalizeFilename(row.name) !== row.name) updateRow(row.clip.id, { name: normalizeFilename(row.name) || row.name });
   };
   const [replaceSourceChecked, setReplaceSourceChecked] = useState(false);
   const [conflicts, setConflicts] = useState<Map<string, string | null>>(() => new Map());
   const [dangers, setDangers] = useState<Map<string, boolean>>(() => new Map());
   const includedRows = useMemo(() => rows.filter((row) => row.included), [rows]);
   // Batch-internal name collisions are computed live: two clips headed for one file would
   // overwrite each other, which no confirmation should ever have to referee.
   const collisions = useMemo(
      () => (effectiveMode === "separate" ? duplicateNames(includedRows.map((row) => row.name)) : new Set<string>()),
      [effectiveMode, includedRows]
   );
   const output = useMemo(
      () => ({
         audioTracks,
         excludedStreams,
         container,
         lossless,
         clipChapters: effectiveMode === "combined" && clipChapters,
      }),
      [audioTracks, excludedStreams, container, lossless, effectiveMode, clipChapters]
   );
   const request = useMemo(
      () => ({
         sourceId: source.id,
         directory,
         mode: effectiveMode,
         name,
         ...output,
         items: includedRows.map((row, index) =>
            effectiveMode === "combined" ? { clip: row.clip, name: `Clip ${index + 1}` } : { clip: row.clip, name: row.name, container: row.container }
         ),
      }),
      [source.id, directory, effectiveMode, name, output, includedRows]
   );
   const [error, setError] = useState<string | null>(null);
   // An error describes the request that failed, so any change to it clears the message.
   useEffect(() => setError(null), [request]);
   const [starting, setStarting] = useState(false);
   const [analysis, setAnalysis] = useState<CutReport[] | null>(null);
   const selectedCount = request.items.length;
   const extensionFor = useCallback(
      (clip: Clip, format: ContainerChoice) => exportExtensionFor(source, clip, { separate: true, unchanged, container: format }),
      [source, unchanged]
   );
   const combinedExtension = container === "auto" ? source.exportExtension : container;
   // The format for all clips reads as mixed once a clip has its own.
   const sharedContainer = rows.every((row) => row.container === container) ? container : null;
   // Errors block export; warnings only explain. Invisible slips are repaired silently.
   const nameErrors = new Map<string, string>();
   const nameWarnings = new Map<string, string>();
   const checkName = (key: string, value: string, extension: string) => {
      const message = filenameError(value, extension);
      if (message) nameErrors.set(key, message);
      const warning = filenameWarning(value);
      if (warning) nameWarnings.set(key, warning);
   };
   if (effectiveMode === "combined") checkName("combined", name, combinedExtension);
   else for (const row of includedRows) checkName(row.clip.id, row.name, extensionFor(row.clip, row.container));
   const selectedKey = JSON.stringify(includedRows.map((row) => ({ clip: row.clip, container: row.container })));
   // Typing a filename must not restart media analysis, so the ranges are compared by value.
   const selectedClips = useMemo(() => JSON.parse(selectedKey) as { clip: Clip; container: ContainerChoice }[], [selectedKey]);
   // Media analysis is independent of filenames and destination checks, and reused at export.
   useEffect(() => {
      let cancelled = false;
      setAnalysis(null);
      if (!selectedClips.length) return;
      window.desktop
         .analyzeExport({
            sourceId: source.id,
            mode: effectiveMode,
            ...output,
            items: selectedClips.map(({ clip, container: format }) =>
               effectiveMode === "combined" ? { clip, name: "clip" } : { clip, name: "clip", container: format }
            ),
         })
         .then((items) => {
            if (!cancelled) setAnalysis(items);
         })
         .catch((value: unknown) => {
            if (!cancelled && !isCancellation(errorText(value))) setError(errorText(value));
         });
      return () => {
         cancelled = true;
         void window.desktop.cancelExportAnalysis();
      };
   }, [source.id, selectedClips, effectiveMode, output]);
   const valid =
      request.items.length > 0 &&
      !!directory.trim() &&
      (effectiveMode === "combined" ? !!name.trim() : request.items.every((item) => !!item.name.trim())) &&
      collisions.size === 0 &&
      nameErrors.size === 0;
   // Main reports conflicts per clip, so the panel never replicates export naming rules.
   // While a recheck is pending the previous results stay shown: clearing them would replay
   // every row's warning animation on unrelated edits, and the recheck itself is debounced.
   useEffect(() => {
      let cancelled = false;
      if (!valid) {
         setConflicts(new Map());
         setDangers(new Map());
         return;
      }
      const timer = window.setTimeout(() => {
         void window.desktop
            .checkExportDestinations(request)
            .then((result) => {
               if (!cancelled) {
                  setConflicts(new Map(result.items.map((item) => [item.clipId ?? "combined", item.conflict])));
                  const nextDangers = new Map<string, boolean>();
                  for (const item of result.items) if (item.danger) nextDangers.set(item.clipId ?? "combined", true);
                  setDangers(nextDangers);
               }
            })
            .catch(() => {
               // Final planning shows destination errors when Export is pressed.
            });
      }, 250);
      return () => {
         cancelled = true;
         window.clearTimeout(timer);
      };
   }, [request, valid]);
   // Main makes the files while the panel is open and saves nothing until Export is pressed.
   const prepared = useRef(false);
   useEffect(() => {
      if (!valid) {
         void window.desktop.prepareExport(null);
         return;
      }
      const timer = window.setTimeout(
         () => {
            prepared.current = true;
            // Problems show in the panel or when Export is pressed.
            void window.desktop.prepareExport(request).catch(() => undefined);
         },
         prepared.current ? 250 : 0
      );
      return () => window.clearTimeout(timer);
   }, [request, valid]);
   useEffect(() => () => void window.desktop.prepareExport(null), []);
   const started = (job: ExportJob, directory: string) => {
      onPreferences((current) => ({
         ...current,
         outputDirectory: chosenDirectory(directory, source.directory),
         recentDirectories: rememberDirectory(current.recentDirectories, directory, source.directory),
      }));
      onStarted(job);
      onClose();
   };
   /** The open video as set up here, together with others that only lose their end card. */
   const planEndCards = (ids: string[]) =>
      window.desktop.planEndCards(ids, nameAltered ? request : { ...request, name: generatedCombined(ids.length) }, combinedPattern);
   const startEndCards = async (plan: EndCardPlan, approved: boolean) => {
      if (plan.sourcePath) await onBeforeSourceReplace();
      try {
         const job = await window.desktop.cutEndCards(plan.id, approved ? approvalFor(plan, plan.originals.length > 0) : undefined);
         started(job, plan.directory);
         return job;
      } catch (value) {
         if (plan.sourcePath) onSourceReplaceStartFailed();
         throw value;
      }
   };
   const start = async (approved?: ExportPlan) => {
      if (!valid || starting) return;
      setStarting(true);
      setError(null);
      let sourceReleased = false;
      try {
         const plan = approved ?? (await window.desktop.planExport(request));
         const unsupported = plan.items.find((item) => item.method === "unsupported");
         if (unsupported) throw new Error(unsupported.message);
         if (!approved && needsApproval(plan)) {
            setConfirmation(plan);
            setReplaceSourceChecked(false);
            setStarting(false);
            return;
         }
         if (plan.sourcePath) {
            sourceReleased = true;
            await onBeforeSourceReplace();
         }
         const job = await window.desktop.startExport(plan.id, approved ? approvalFor(plan) : undefined);
         setConfirmation(null);
         started(job, plan.directory);
      } catch (value) {
         if (sourceReleased) onSourceReplaceStartFailed();
         setConfirmation(null);
         setError(errorText(value));
         setStarting(false);
      }
   };
   return {
      sourceAudio,
      otherStreams,
      directory,
      setDirectory,
      mode: effectiveMode,
      setMode,
      singleTarget,
      audioTracks,
      setAudioTracks,
      excludedStreams,
      setExcludedStreams,
      container,
      setContainer,
      setRowContainer,
      sharedContainer,
      choices,
      combinedExtension,
      extensionFor,
      lossless,
      setLossless,
      clipChapters,
      setClipChapters,
      advanced,
      setAdvanced,
      name,
      setName: setCombinedName,
      setRowName,
      setIncluded,
      normalizeName,
      rows,
      confirmation,
      setConfirmation,
      replaceSourceChecked,
      setReplaceSourceChecked,
      conflicts,
      dangers,
      collisions,
      nameErrors,
      nameWarnings,
      request,
      error,
      setError,
      starting,
      analysis,
      selectedCount,
      valid,
      start,
      planEndCards,
      startEndCards,
      combinedPattern,
      setCombinedPattern,
      combinedPatternError: filenameError(generatedCombined()),
      clipPattern,
      setClipPattern,
   };
}
