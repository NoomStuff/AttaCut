import { useState } from "react";
import { useExport, type ExportOptions } from "../export/useExport";
import type { EndCardLook } from "../lib/endCardRest";
import { EndCardWall } from "./EndCardWall";
import { NamePattern } from "./NamePattern";
import type { HelpTab } from "./HelpPanel";
import { containerNames } from "../../../shared/export-format";
import type { ContainerChoice } from "../../../shared/export-format";
import type { MediaStream } from "../../../shared/types";
import { formatTime } from "../../../shared/time";
import { normalizeFilename } from "../../../shared/filename";
import { faArrowUpFromBracket, faChevronRight, faCircleExclamation, faCircleInfo, faScissors, faTriangleExclamation } from "@fortawesome/free-solid-svg-icons";
import { AdvancedSection } from "./AdvancedSection";
import { ExportConfirmation } from "./ExportConfirmation";
import { WarnedField } from "./FieldWarning";
import { describeExport, describeLeftOutAudio } from "../export/describeExport";
import { OutputDirectoryField } from "./OutputDirectoryField";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { Button, Modal, Toggle } from "./Controls";
import { DropdownSelect } from "./DropdownSelect";
import { SegmentedControl } from "./SegmentedControl";
import { errorText } from "../lib/errors";
import { clipColor } from "../editor/colors";
import { audioTrackLabel } from "../playback/audioSelection";

function streamLabel(stream: MediaStream, index: number): string {
   const detail = [stream.title, stream.language && stream.language !== "und" ? stream.language : ""].filter(Boolean).join(", ");
   const kind =
      stream.type === "subtitle"
         ? "Subtitles"
         : stream.type === "data"
           ? "Telemetry"
           : stream.type === "attachment"
             ? "Attachment"
             : stream.attachedPicture
               ? "Cover picture"
               : `Track ${index + 1}`;
   return `${kind}${detail ? ` · ${detail}` : ""} (${stream.codec})`;
}

export function ExportPanel(
   props: ExportOptions & {
      windows: boolean;
      endCards: EndCardLook | null;
      /** These videos were exported or left out, so they aren't offered again. */
      onEndCardsDone: (exported: string[], left: string[]) => void;
      onHelp?: (topic: HelpTab) => void;
   }
) {
   const { source, windows, endCards, onEndCardsDone, onClose, onHelp } = props;
   const {
      sourceAudio,
      otherStreams,
      directory,
      setDirectory,
      mode,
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
      setName,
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
      combinedPatternError,
      clipPattern,
      setClipPattern,
   } = useExport(props);
   const [reviewing, setReviewing] = useState(false);
   const includedIds = new Set(rows.filter((row) => row.included).map((row) => row.clip.id));
   const checked = analysis?.filter((item) => includedIds.has(item.clip.id)) ?? [];
   const leftOutAudio = describeLeftOutAudio(sourceAudio.length, audioTracks.length);
   const note =
      analysis && request.items.length > 0
         ? describeExport({
              source,
              clips: rows.filter((row) => row.included).map((row) => row.clip),
              reports: checked,
              lossless,
              leftOutAudio,
           })
         : null;
   const ready = !starting && valid && note?.tone !== "problem";
   const others = endCards?.others ?? [];
   const trash = windows ? "Recycle Bin" : "Trash";
   const exported = new Map(checked.map((item) => [item.clip.id, item.clip]));
   const keptOther = otherStreams.filter((stream) => !excludedStreams.includes(stream.index));
   const formatLabel = (value: ContainerChoice) =>
      value === "auto"
         ? source.exportExtension === source.extension.toLowerCase()
            ? `Source (${source.exportExtension})`
            : `Automatic (${source.exportExtension})`
         : `${containerNames[value]} (${value})`;
   const formatPicker = (props: { label: string; value: ContainerChoice | null; trigger: string; onChange: (value: ContainerChoice) => void }) =>
      choices.length ? (
         <DropdownSelect
            className="format-picker"
            label={props.label}
            options={(["auto", ...choices] as const).map((value) => ({ value, label: formatLabel(value) }))}
            value={props.value ? [props.value] : []}
            required
            disabled={starting}
            onChange={(values) => props.onChange((values[0] as ContainerChoice | undefined) ?? "auto")}
            trigger={<span className="filename-extension">{props.trigger}</span>}
         />
      ) : (
         <span className="format-picker static filename-extension">{props.trigger}</span>
      );
   const advancedSummary = [
      lossless ? "Force lossless" : "",
      excludedStreams.length ? `${excludedStreams.length} ${excludedStreams.length === 1 ? "track" : "tracks"} off` : "",
      mode === "combined" && clipChapters && !singleTarget ? "Clip chapters" : "",
   ]
      .filter(Boolean)
      .join(", ");
   return (
      <>
         <Modal
            key="options"
            closeDisabled={starting}
            title={mode === "combined" ? "Export video" : selectedCount === 1 ? "Export clip" : "Export clips"}
            onClose={() => {
               if (!starting) onClose();
            }}
            onEnter={() => {
               if (ready) void start();
            }}
            className="panel-modal export-modal"
         >
            <div className="modal-body">
               <SegmentedControl
                  label="Export mode"
                  value={mode}
                  onChange={setMode}
                  disabled={starting || singleTarget}
                  options={[
                     { value: "combined", label: "Single video" },
                     { value: "separate", label: "Separate clips" },
                  ]}
               />
               <div className="field-stack export-options" key={mode}>
                  <div className="card">
                     <div className="field export-section">
                        <label className="field-label" htmlFor="destination">
                           Save to
                        </label>
                        <OutputDirectoryField
                           id="destination"
                           sourceDirectory={source.directory}
                           recent={props.preferences.recentDirectories}
                           value={directory}
                           disabled={starting}
                           onChange={setDirectory}
                           onError={(value) => setError(errorText(value))}
                        />
                     </div>
                     {mode === "combined" && (
                        <div className="field export-section">
                           <label className="field-label" htmlFor="combined-name">
                              Filename
                           </label>
                           <div className="filename-field">
                              <WarnedField
                                 message={nameErrors.get("combined") ?? conflicts.get("combined") ?? nameWarnings.get("combined") ?? null}
                                 tone={nameErrors.has("combined") || dangers.get("combined") ? "danger" : "warning"}
                              >
                                 <input
                                    id="combined-name"
                                    aria-label="Combined filename"
                                    aria-invalid={nameErrors.has("combined")}
                                    value={name}
                                    disabled={starting}
                                    onBlur={() => normalizeName()}
                                    onChange={(event) => setName(event.target.value)}
                                 />
                              </WarnedField>
                              {formatPicker({ label: "Export format", value: container, trigger: combinedExtension, onChange: setContainer })}
                           </div>
                        </div>
                     )}
                     {sourceAudio.length === 1 && (
                        <Toggle
                           label="Export audio"
                           checked={audioTracks.length === 1}
                           disabled={starting}
                           onChange={(checked) => setAudioTracks(checked ? [sourceAudio[0]!.index] : [])}
                        />
                     )}
                     {sourceAudio.length > 1 && (
                        <div className="field export-section">
                           <span className="field-label">Audio tracks</span>
                           <DropdownSelect
                              label="Audio tracks to export"
                              options={sourceAudio.map((track, index) => ({ value: String(track.index), label: audioTrackLabel(track, index) }))}
                              value={audioTracks.map(String)}
                              multiple
                              disabled={starting}
                              onChange={(values) => setAudioTracks(values.map(Number))}
                              trigger={
                                 audioTracks.length === sourceAudio.length
                                    ? "All audio tracks"
                                    : audioTracks.length === 1
                                      ? audioTrackLabel(
                                           sourceAudio.find((track) => track.index === audioTracks[0])!,
                                           sourceAudio.findIndex((track) => track.index === audioTracks[0])
                                        )
                                      : `${audioTracks.length} audio tracks`
                              }
                           />
                        </div>
                     )}
                  </div>
                  {rows.length > 1 && (
                     <div className="card">
                        <div className="export-list-heading">
                           {mode === "separate" ? (
                              <NamePattern label="Clip names" value={clipPattern} disabled={starting} onChange={setClipPattern} />
                           ) : (
                              <span>Clips</span>
                           )}
                           {mode === "separate" &&
                              choices.length > 0 &&
                              formatPicker({
                                 label: "Format for all clips",
                                 value: sharedContainer,
                                 trigger: sharedContainer ? `All ${sharedContainer === "auto" ? source.exportExtension : sharedContainer}` : "Mixed",
                                 onChange: setContainer,
                              })}
                           <span>Duration</span>
                        </div>
                        {rows.map((row, index) => {
                           // With Force lossless the exported range can be wider than the clip; show what exports.
                           const range = mode === "separate" && lossless ? (exported.get(row.clip.id) ?? row.clip) : row.clip;
                           const widened = Math.abs(range.end - range.start - (row.clip.end - row.clip.start)) > 0.0005;
                           // A batch collision outranks a disk conflict: it must be fixed before
                           // Export unlocks, while a replace can still be confirmed.
                           const collides = mode === "separate" && row.included && collisions.has(normalizeFilename(row.name).toLowerCase());
                           const conflict =
                              nameErrors.get(row.clip.id) ??
                              (collides
                                 ? "Another clip exports to this name"
                                 : mode === "separate" && row.included
                                   ? (conflicts.get(row.clip.id) ?? nameWarnings.get(row.clip.id) ?? null)
                                   : null);
                           const tone = nameErrors.has(row.clip.id) || collides || dangers.get(row.clip.id) ? "danger" : "warning";
                           return (
                              <div key={row.clip.id} className="export-row" data-included={row.included}>
                                 <input
                                    type="checkbox"
                                    aria-label={`Export clip ${index + 1}`}
                                    checked={row.included}
                                    disabled={starting}
                                    onChange={(event) => setIncluded(index, event.target.checked)}
                                 />
                                 <span className="color-dot" style={{ background: clipColor(row.clip.color) }} />
                                 {mode === "combined" ? (
                                    <span className="export-clip-name">Clip {index + 1}</span>
                                 ) : (
                                    <span className="filename-field">
                                       <WarnedField message={conflict} tone={tone}>
                                          <input
                                             aria-label={`Clip ${index + 1} filename`}
                                             aria-invalid={nameErrors.has(row.clip.id)}
                                             value={row.name}
                                             onBlur={() => normalizeName(index)}
                                             disabled={starting}
                                             onChange={(event) => setRowName(index, event.target.value)}
                                          />
                                       </WarnedField>
                                       {formatPicker({
                                          label: `Clip ${index + 1} format`,
                                          value: row.container,
                                          trigger: extensionFor(row.clip, row.container),
                                          onChange: (value) => setRowContainer(index, value),
                                       })}
                                    </span>
                                 )}
                                 <time data-widened={widened}>{formatTime(range.end - range.start)}</time>
                              </div>
                           );
                        })}
                     </div>
                  )}
               </div>
               <AdvancedSection open={advanced} summary={advancedSummary} onToggle={() => setAdvanced(!advanced)}>
                  <Toggle
                     label="Force lossless export"
                     description="Never encode frames again. Each clip grows to the nearest keyframes, so it can start and end a moment outside your cuts."
                     checked={lossless}
                     disabled={starting}
                     onChange={setLossless}
                  />
                  {mode === "combined" && !singleTarget && (
                     <Toggle
                        label="Chapter for each clip"
                        description="Marks where each clip starts in the video. The original video's chapters are left out."
                        checked={clipChapters}
                        disabled={starting}
                        onChange={setClipChapters}
                     />
                  )}
                  {otherStreams.length > 0 && (
                     <div className="field export-section">
                        <span className="field-label">Subtitles and other tracks</span>
                        <DropdownSelect
                           label="Other tracks to export"
                           options={otherStreams.map((stream, index) => ({ value: String(stream.index), label: streamLabel(stream, index) }))}
                           value={keptOther.map((stream) => String(stream.index))}
                           multiple
                           disabled={starting}
                           onChange={(values) =>
                              setExcludedStreams(otherStreams.filter((stream) => !values.includes(String(stream.index))).map((stream) => stream.index))
                           }
                           trigger={
                              keptOther.length === otherStreams.length
                                 ? "All kept"
                                 : keptOther.length === 0
                                   ? "None"
                                   : `${keptOther.length} of ${otherStreams.length} kept`
                           }
                        />
                     </div>
                  )}
               </AdvancedSection>
               {others.length > 0 && mode === "combined" && ready && analysis && (
                  <button type="button" className="card export-end-cards" onClick={() => setReviewing(true)}>
                     <FontAwesomeIcon icon={faScissors} />
                     <span>
                        {endCards?.looking
                           ? `Cut more end cards in this folder (${others.length} so far)`
                           : `Cut ${others.length} more end ${others.length === 1 ? "card" : "cards"} in this folder`}
                     </span>
                     <FontAwesomeIcon icon={faChevronRight} />
                  </button>
               )}
               {error && (
                  <div className="inline-error" role="alert">
                     {error}
                  </div>
               )}
            </div>
            <div className="modal-footer">
               <div className="export-notes">
                  {collisions.size > 0 && (
                     <p className="export-note problem" role="alert">
                        <FontAwesomeIcon icon={faTriangleExclamation} />
                        <span>Some clips export to the same file name. Give each clip its own name.</span>
                     </p>
                  )}
                  {note && (
                     <p className={`export-note ${note.tone}`}>
                        <FontAwesomeIcon icon={note.tone === "problem" ? faCircleExclamation : faCircleInfo} />
                        <span>
                           {note.text && `${note.text} `}
                           {note.changes && <span className="export-note-change">{note.changes} </span>}
                           <button className="link" onClick={() => onHelp?.(note.topic)}>
                              Learn more
                           </button>
                        </span>
                     </p>
                  )}
               </div>
               <Button
                  variant="primary"
                  icon={faArrowUpFromBracket}
                  disabled={!ready}
                  onClick={() => {
                     void start();
                  }}
               >
                  {starting ? "Exporting…" : mode === "combined" ? "Export video" : selectedCount === 1 ? "Export clip" : `Export ${selectedCount} clips`}
               </Button>
            </div>
         </Modal>
         {reviewing && endCards && (
            <EndCardWall
               videos={endCards.open ? [endCards.open, ...others] : others}
               looking={endCards.looking}
               pattern={combinedPattern}
               patternError={combinedPatternError}
               onPattern={setCombinedPattern}
               trash={trash}
               plan={planEndCards}
               onStart={async (plan, approved, left) => {
                  const job = await startEndCards(plan, approved);
                  onEndCardsDone(
                     job.items.map(({ id }) => id),
                     left
                  );
               }}
               onClose={() => setReviewing(false)}
            />
         )}
         {confirmation && (
            <ExportConfirmation
               plan={confirmation}
               leftOutAudio={leftOutAudio}
               target={mode === "combined" ? "the video" : selectedCount === 1 ? "the clip" : "the clips"}
               trash={trash}
               starting={starting}
               replaceSource={replaceSourceChecked}
               onReplaceSource={setReplaceSourceChecked}
               onCancel={() => setConfirmation(null)}
               onConfirm={() => void start(confirmation)}
            />
         )}
      </>
   );
}
