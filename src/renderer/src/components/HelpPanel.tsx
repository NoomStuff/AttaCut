import { useContext, useRef, useState } from "react";
import type { ReactNode } from "react";
import { Modal } from "./Controls";
import { TabList } from "./TabList";
import { CommandContext, bindingsFor, displayBindings } from "../editor/commands";
import type { CommandId } from "../editor/commands";

export type HelpTab = "intro" | "start" | "clips" | "lossless" | "export";

function Shortcut({ command }: { command: CommandId }) {
   const context = useContext(CommandContext);
   const binding = context && displayBindings(bindingsFor(command, context.overrides), context.mac);
   return binding ? <kbd className="keycap">{binding}</kbd> : null;
}

function HoldSnapHint() {
   const modifier = useContext(CommandContext)?.holdToSnap ?? "Alt";
   return modifier === "none" ? <>the Hold to snap key in Settings</> : <kbd className="keycap">{modifier === "Control" ? "Ctrl" : modifier}</kbd>;
}

/** A term and its explanation, with the shortcut on the right. */
function Row({ term, command, children }: { term: string; command?: CommandId; children: ReactNode }) {
   return (
      <div className="help-row">
         <dt>{term}</dt>
         <dd>{children}</dd>
         <span className="help-key">{command && <Shortcut command={command} />}</span>
      </div>
   );
}

const topics: { id: HelpTab; label: string; body: ReactNode }[] = [
   {
      id: "intro",
      label: "Introduction",
      body: (
         <>
            <p>Welcome to AttaCut!</p>
            <h3>What is this thing?</h3>
            <p>It's a simple app designed for cutting clips out of a video as fast as possible. Open the file, grab the part you want, save it, done.</p>
            <p>
               You mark ranges to keep them. Most of the video can be copied straight over into your new file, so exports are fast and the result looks like
               what you previewed.
            </p>
            <p>Feel free to read the other tabs if you want to learn more or are stuck.</p>
         </>
      ),
   },
   {
      id: "start",
      label: "Getting started",
      body: (
         <>
            <p>You generally work like this.</p>
            <ol>
               <li>
                  Open a recording: drag the file onto the window, or press <Shortcut command="open" />. The arrows at the sides of the video, or{" "}
                  <Shortcut command="previousFile" /> and <Shortcut command="nextFile" />, step to the other videos in its folder.
               </li>
               <li>
                  The whole video starts as one clip. Pull the timeline handles inward to cut the ends off. For a section in the middle, split the clip at both
                  sides and delete the part between.
               </li>
               <li>Press Export, pick a folder, and save the clips as separate files or a single video.</li>
            </ol>
            <h3>Good to know</h3>
            <ul>
               <li>Your latest recording and its cuts are remembered, so restarting AttaCut restores your edit. Recent files keep their cuts too.</li>
               <li>
                  Save project (<Shortcut command="saveProject" />) keeps an edit in an .attacut file. It points to the original video, so keep that too.
               </li>
               <li>
                  Play runs through the whole recording. The "Play kept clips only" setting skips the gaps, and <Shortcut command="preview" /> plays only the
                  current clip.
               </li>
               <li>
                  To jump somewhere, press <Shortcut command="palette" /> and type a time like 1:30, a step like +10, or "clip 3".
               </li>
               <li>Hold the video to watch at 2× until you let go. Scroll over it to change the volume, or right-click it for more actions.</li>
               <li>
                  Most actions have a shortcut, and you can rebind all of them. Press <Shortcut command="shortcuts" /> to see the list.
               </li>
            </ul>
         </>
      ),
   },
   {
      id: "clips",
      label: "Clips and gaps",
      body: (
         <>
            <p>A clip is a range that will be in the export. A gap is the space between clips, and everything inside a gap is left out of the export.</p>
            <p>A new video starts as one clip covering the whole recording. By trimming, splitting and deleting, you choose what to keep.</p>
            <h3>Your toolbox</h3>
            <dl className="card">
               <Row term="Trim">
                  Drag a clip handle on the timeline, or press <Shortcut command="setStart" /> / <Shortcut command="setEnd" /> to trim left or right from the
                  playhead.
               </Row>
               <Row term="Split" command="split">
                  Cuts a clip in two at the playhead, so a middle section can be removed.
               </Row>
               <Row term="Delete" command="delete">
                  Removes the highlighted clip. Its range becomes a gap.
               </Row>
               <Row term="Add">Turns the whole gap at the playhead back into a clip.</Row>
               <Row term="Merge" command="merge">
                  Joins two neighbouring clips back together. Put the playhead on their shared cut first.
               </Row>
               <Row term="Toggle" command="toggleClip">
                  Removes the clip at the playhead, or adds one if it's in a gap.
               </Row>
               <Row term="Invert">Turns every gap into a clip and every clip into a gap. You'll find it in the Edit menu.</Row>
            </dl>
         </>
      ),
   },
   {
      id: "lossless",
      label: "Cutting losslessly",
      body: (
         <>
            <p>
               Videos don't store every frame in full. A <strong>keyframe</strong> holds a complete picture, and most other frames only record what changed
               since the last one.
            </p>
            <h3>Why this matters</h3>
            <p>
               An export can only copy the original data cleanly from a keyframe. So the few frames between your cut and the next keyframe may have to be
               encoded again, losing a little quality. The rest of the clip is copied losslessly.
            </p>
            <h3>If you want lossless cuts</h3>
            <p>
               Turn on <strong>keyframe snapping</strong> with the magnet button, by pressing <Shortcut command="snap" />, or by holding <HoldSnapHint />.
               Keyframes then show as red ticks above the timeline, and handles and splits snap to them. You get fewer places to cut, but keep the original
               quality.
            </p>
            <p>
               <strong>Force lossless export</strong>, under Advanced in the export dialog, does this at export time without moving your clips. Each clip starts
               at the keyframe before your start, so it can run a little longer than you marked, but nothing you selected is cut off. If you join clips that are
               close together, the part between them can come back too.
            </p>
            <p>Either way, the export dialog tells you how much would be encoded again before you start.</p>
         </>
      ),
   },
   {
      id: "export",
      label: "Export",
      body: (
         <>
            <h3>Saving your clips</h3>
            <p>
               Pick a folder and a filename. <strong>Separate clips</strong> saves each clip as its own file. <strong>Single video</strong> joins them into one
               file in order, leaving out the gaps.
            </p>
            <p>
               The picker at the end of a filename changes the format, for example to MP4 for an MKV recording. The video and sound are copied as they are. You
               can also choose which audio tracks to keep.
            </p>
            <p>
               Exporting with the same settings again? Press <Shortcut command="export" />, then <kbd className="keycap">Enter</kbd>.
            </p>
            <h3>Saving a frame</h3>
            <p>
               <Shortcut command="copyFrame" /> copies the current frame, ready to paste. <Shortcut command="frame" /> saves it as a picture, and lets you step
               to the exact one first.
            </p>
            <h3>Advanced</h3>
            <p>Force a lossless export, add a chapter for each clip to a single video, or leave out subtitles and other extra tracks.</p>
            <h3>When AttaCut asks first</h3>
            <p>
               If a cut needs a large section encoded again, you confirm the quality change first. Replacing a file also asks, and the old file goes to the
               Recycle Bin or Trash. If its drive doesn't have one, like most USB sticks, AttaCut copies the old file to your computer's first.
            </p>
         </>
      ),
   },
];

export function HelpPanel({ initialTab = "intro", onClose }: { initialTab?: HelpTab; onClose: () => void }) {
   const [tab, setTab] = useState<HelpTab>(initialTab);
   const body = useRef<HTMLDivElement>(null);
   return (
      <Modal
         title="Help"
         onClose={onClose}
         className="panel-modal"
         tabs={
            <TabList
               label="Help topics"
               tabs={topics}
               value={tab}
               onChange={(next) => {
                  setTab(next);
                  body.current?.scrollTo(0, 0);
               }}
            />
         }
      >
         <div className="modal-body help-body" key={tab} ref={body}>
            {topics.find((topic) => topic.id === tab)!.body}
         </div>
      </Modal>
   );
}
