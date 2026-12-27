import { constrainViewStart, frameLevelActive, heldViewStart, minimumViewLength, restingTime, zoomLength } from "../editor/timelineView";
import type { OverviewHold } from "../editor/timelineView";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as ReactPointerEvent } from "react";
import type { EditDocument } from "../editor/model";
import { clipChanges } from "../editor/clipChanges";
import type { Clip } from "../../../shared/types";
import type { DetectedRange } from "../../../shared/media";
import type { ExitingClip } from "../editor/clipChanges";
import { clipColor } from "../editor/colors";
import { trimClip, minClipLength, timeEpsilon } from "../editor/model";
import type { PlaybackClock } from "../playback/clock";
import { clamp, formatTime } from "../../../shared/time";
import { resolveBoundary, snapPlayhead, stepBoundary } from "../editor/navigation";
import { IconButton } from "./Controls";
import { KeyframeRuler, keyframeWaveMs, TimelineRuler } from "./TimelineRuler";
import type { FrameGrid } from "../editor/frameGrid";
import { EndCardMark } from "./EndCardMark";
import { TimelineOverview } from "./TimelineOverview";
import { TimelinePlayhead } from "./TimelinePlayhead";
import { LiftedWaveform, TimelineWaveform } from "./TimelineWaveform";
import { SkimLine } from "../skim/SkimView";
import type { Skimmer } from "../skim/skimmer";
import { pointerSmoothingMs, useSmoothValue } from "../lib/motion";
import { useTimelineMotion } from "../lib/timelineMotion";
import { useClipMotion } from "../lib/clipMotion";
import type { Waveform } from "../lib/waveform";
import { faCaretLeft, faCaretRight, faChevronLeft, faChevronRight } from "@fortawesome/free-solid-svg-icons";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";

interface TimelineProps {
   skimmer: Skimmer | null;
   document: EditDocument;
   duration: number;
   frameStep: number;
   clock: PlaybackClock;
   previewTime: () => number;
   fitToken: number;
   zoomRequest: { id: number; direction: number };
   viewRequest: { id: number; start: number; end: number; zoom: boolean };
   keyframes: number[];
   frames: FrameGrid;
   snapping: boolean;
   playing: boolean;
   trimAnimating: boolean;
   /** The clips as a tool left them after removing parts, which are shown leaving. */
   carved: Clip[] | null;
   waveform: Waveform | null;
   /** An ending an app added, offered for removal. */
   endCard: DetectedRange | null;
   onSelect: (id: string) => void;
   onCommit: (document: EditDocument, group?: string) => void;
   // Pass the raw pointer time as `hover`, so boundary picks know which side the pointer is on.
   onSeek: (time: number, preservePriority?: boolean, glide?: boolean, side?: "start" | "end", hover?: number, frame?: number) => void;
   onDraft: (document: EditDocument | null) => void;
   onZoom: (percent: number, viewportWidth: number) => void;
   onTrimming: (active: boolean) => void;
   onContextMenu: (at: { x: number; y: number }) => void;
   initialView?: { start: number; length: number } | undefined;
   onView?: (view: { start: number; length: number }) => void;
}
interface Drag {
   pointerId: number;
   lastClientX: number;
   original: EditDocument;
   id: string;
   side: "start" | "end";
   target: HTMLElement;
}
/** Below this many clips all of them are drawn, so keyboard focus can reach a handle outside the view. */
const alwaysDrawn = 100;

export function Timeline({
   skimmer,
   document,
   duration,
   frameStep,
   clock,
   previewTime,
   fitToken,
   zoomRequest,
   viewRequest,
   keyframes,
   frames,
   snapping,
   playing,
   trimAnimating,
   carved,
   endCard,
   waveform,
   onSelect,
   onCommit,
   onSeek,
   onDraft,
   onZoom,
   onTrimming,
   onContextMenu,
   initialView,
   onView,
}: TimelineProps) {
   const section = useRef<HTMLElement>(null);
   const keyboardGesture = useRef<string | null>(null);
   const viewport = useRef<HTMLDivElement>(null);
   const [view, setView] = useState(() => {
      if (!initialView) return { start: 0, length: duration };
      const length = clamp(initialView.length, minimumViewLength(duration), duration);
      return { length, start: constrainViewStart(initialView.start, length, duration) };
   });
   // Opening fit and zoom requests would undo a restored view.
   const [opened] = useState({ fit: fitToken, zoom: zoomRequest.id, restored: !!initialView });
   useEffect(() => onView?.(view), [view, onView]);
   const [draft, setDraft] = useState<EditDocument | null>(null);
   const [presence, setPresence] = useState({
      clips: document.clips,
      entering: [] as string[],
      exiting: [] as ExitingClip[],
      /** A tool made the last change, so its dialog is still fading. */
      carved: false,
      flashes: new Map<string, ("start" | "end")[]>(),
      seams: [] as { time: number; color: number }[],
      feedback: null as ReturnType<typeof clipChanges> | null,
   });
   if (presence.clips !== document.clips) {
      const kept = new Set(document.clips.map((clip) => clip.id));
      const changes = clipChanges(presence.clips, document.clips, document.clips === carved);
      const visible = changes.flashes.size + changes.entering.length + changes.exiting.length > 0;
      setPresence({
         clips: document.clips,
         carved: visible ? document.clips === carved : presence.carved,
         entering: [...new Set([...presence.entering.filter((id) => kept.has(id)), ...changes.entering])],
         flashes: new Map([...presence.flashes].filter(([id]) => kept.has(id)).concat([...changes.flashes])),
         seams: [...presence.seams.filter((seam) => !changes.seams.some((next) => next.time === seam.time)), ...changes.seams],
         exiting: [
            ...presence.exiting.filter(({ clip, part }) => part || !kept.has(clip.id)),
            // Out of view nothing would end their animation.
            ...changes.exiting.filter(({ clip }) => clip.end > view.start && clip.start < view.start + view.length),
         ],
         feedback: changes.flashes.size || changes.entering.length || changes.seams.length ? changes : presence.feedback,
      });
   }
   useLayoutEffect(() => {
      const feedback = presence.feedback;
      if (!feedback) return;
      // Reused clip nodes keep their CSS animations, so only the latest feedback is replayed.
      for (const element of section.current!.querySelectorAll<HTMLElement>("[data-clip-id]")) {
         const id = element.dataset["clipId"]!;
         if (!feedback.flashes.has(id) && !feedback.entering.includes(id)) continue;
         for (const animation of element.getAnimations({ subtree: true })) {
            if (animation instanceof CSSAnimation && ["clip-flash", "clip-enter", "split-start", "split-end", "split-grip"].includes(animation.animationName)) {
               animation.cancel();
               animation.play();
            }
         }
      }
      for (const element of section.current!.querySelectorAll<HTMLElement>(".merging-seam")) {
         if (!feedback.seams.some((seam) => seam.time === Number(element.dataset["time"]))) continue;
         for (const animation of element.getAnimations()) {
            animation.cancel();
            animation.play();
         }
      }
   }, [presence.feedback]);
   const [hoveredEdge, setHoveredEdge] = useState<{ id: string; side: "start" | "end" } | null>(null);
   const prevSnapping = useRef(snapping);
   const [pop, setPop] = useState<{ time: number; token: number } | null>(null);
   const [tickExit, setTickExit] = useState<{ time: number } | null>(null);
   if (prevSnapping.current !== snapping) {
      prevSnapping.current = snapping;
      if (snapping) setPop((current) => ({ time: clock.get(), token: (current?.token ?? 0) + 1 }));
      else setTickExit({ time: clock.get() });
   }
   useEffect(() => {
      // Cleared once the furthest tick has landed.
      if (!pop) return;
      const timer = window.setTimeout(() => setPop(null), keyframeWaveMs + 260);
      return () => window.clearTimeout(timer);
   }, [pop]);
   useEffect(() => {
      if (!tickExit) return;
      const timer = window.setTimeout(() => setTickExit(null), keyframeWaveMs + 180);
      return () => window.clearTimeout(timer);
   }, [tickExit]);
   const draftRef = useRef<EditDocument | null>(null);
   const drag = useRef<Drag | null>(null);
   // The edge trails the pointer a little. After a release it still travels the rest of the way to where the pointer let go.
   const landing = useRef<Pick<Drag, "id" | "side"> | null>(null);
   // Clip-moved feedback waits for a real boundary change, so grabbing a handle alone shows nothing.
   const [dragMoved, setDragMoved] = useState(false);
   const scrubbing = useRef<number | null>(null);
   const [panActive, setPanActive] = useState(false);
   const panning = useRef<{ pointerId: number; x: number; start: number; length: number } | null>(null);
   const overviewHold = useRef<OverviewHold | null>(null);
   const pressScrub = useRef<number | null>(null);
   const latest = useRef({ view, duration, playing });
   const latestDrawn = useRef({ start: 0, length: duration });
   // The loading screen draws the same timeline, so its width gives the first frame the right handles.
   const [viewportWidth, setViewportWidth] = useState(() => window.document.querySelector(".timeline-viewport")?.clientWidth ?? 0);
   const [chipWidth, setChipWidth] = useState(0);
   // Middle-button panning stays 1:1 and the overview trails the pointer like a handle does. Every other view change eases to its target.
   const drawn = useTimelineMotion(view, {
      duration,
      playing,
      time: previewTime,
      pointer: panning.current !== null || drag.current !== null || scrubbing.current !== null || overviewHold.current !== null,
      immediate: () => panning.current !== null,
      follow: () => overviewHold.current !== null,
   });
   const { start: drawnStart, length: drawnLength } = drawn;
   latestDrawn.current = drawn;
   const visible = draft ?? document;
   const drawnClips = useClipMotion(visible.clips, trimAnimating && drag.current === null);
   const dragging = drag.current;
   const shownClips = useMemo(() => {
      const clips = visible.clips.map((clip, index) => ({ clip, index }));
      if (clips.length <= alwaysDrawn) return clips;
      const from = drawn.start - drawn.length / 4;
      const to = drawn.start + drawn.length * 1.25;
      return clips.filter(({ clip }) => (clip.end >= from && clip.start <= to) || clip.id === visible.selectedId || clip.id === dragging?.id);
   }, [visible, drawn.start, drawn.length, dragging]);
   const moving = dragging ?? landing.current;
   const movingClip = moving && visible.clips.find((clip) => clip.id === moving.id);
   const edge = moving && movingClip ? { id: moving.id, side: moving.side, target: movingClip[moving.side] } : null;
   // The playhead leaf mirrors this follower, so the edge and the playhead line cannot drift apart.
   const dragDrawTime = useSmoothValue(edge?.target ?? 0, {
      ...(edge ? { follow: pointerSmoothingMs } : { duration: 170 }),
      snap: () => playing && !!edge,
      key: edge ? "drag:" + edge.id + ":" + edge.side : "idle",
   });
   const drawEdge = edge ? dragDrawTime : 0;
   const edgeId = edge?.id;
   const edgeSide = edge?.side;
   useLayoutEffect(() => {
      if (!dragging && (!edge || edge.target === dragDrawTime)) landing.current = null;
   });
   useLayoutEffect(() => {
      const element = viewport.current!;
      const measure = () => {
         setViewportWidth(element.clientWidth);
         const chip = element.querySelector<HTMLElement>(".timeline-time");
         if (chip) setChipWidth(chip.offsetWidth);
      };
      measure();
      const observer = new ResizeObserver(measure);
      observer.observe(element);
      return () => observer.disconnect();
   }, []);
   const pxPerSecond = viewportWidth > 0 && drawn.length > 0 ? viewportWidth / drawn.length : 0;
   const frameLevel = frameLevelActive(drawn.length, frameStep);
   latest.current = { view, duration, playing };
   useEffect(() => onZoom((100 * duration) / view.length, viewportWidth), [duration, view.length, viewportWidth, onZoom]);
   useEffect(() => {
      if (opened.restored && fitToken === opened.fit) return;
      setView({ start: 0, length: duration });
   }, [duration, fitToken, opened]);
   useEffect(() => {
      if (!viewRequest.id) return;
      setView((current) => {
         const { start, end } = viewRequest;
         if (!viewRequest.zoom) {
            const until = current.start + current.length;
            if (start >= current.start && end <= until) return current;
            // A range too long to fit has no better place to scroll to while a part of it shows.
            if (end - start > current.length && start < until && end > current.start) return current;
            const center = (start + end) / 2;
            return { length: current.length, start: clamp(center - current.length / 2, 0, duration - current.length) };
         }
         // The half-second zoom floor and the timeline ends limit how close the handles can get.
         const length = clamp((end - start) / 0.8, minimumViewLength(duration), duration);
         return { length, start: constrainViewStart(start - length * 0.1, length, duration, latest.current.playing ? clock.get() : undefined) };
      });
   }, [viewRequest, duration, clock]);
   useEffect(() => {
      if (opened.restored && zoomRequest.id === opened.zoom) return;
      setView((current) => {
         const length = zoomLength(current.length, duration, zoomRequest.direction);
         const playhead = clock.get();
         const visible = latestDrawn.current;
         const focus = playhead >= visible.start && playhead <= visible.start + visible.length ? playhead : visible.start + visible.length / 2;
         const fraction = (focus - visible.start) / visible.length;
         if (overviewHold.current) return { length, start: heldViewStart(overviewHold.current, length, duration) };
         return { length, start: constrainViewStart(focus - fraction * length, length, duration, latest.current.playing ? playhead : undefined) };
      });
   }, [zoomRequest, duration, clock, opened]);
   // Keep the playhead in the center 80% of a zoomed-in view, paging to 10% or 90% on overflow.
   // Only playhead motion corrects the view, so zooming and panning never shift it.
   // It listens to the clock directly so playback does not re-render the Timeline.
   const lastPanTime = useRef(-1);
   useEffect(() => {
      return clock.subscribe(() => {
         const current = clock.get();
         // A view that scrolls under the pointer would put it over another frame.
         const pointed = pressScrub.current !== null || scrubbing.current !== null;
         if (pointed) lastPanTime.current = current;
         if (pointed || drag.current || panning.current || overviewHold.current || current === lastPanTime.current) return;
         lastPanTime.current = current;
         const { duration: total } = latest.current;
         // Update from the pending view, not the last render, so wheel and zoom updates are kept.
         setView((currentView) => {
            if (currentView.length >= total - 0.0001) {
               return currentView;
            }
            const margin = currentView.length * 0.1;
            let start: number | null = null;
            if (current < currentView.start + margin) start = current - margin;
            else if (current > currentView.start + currentView.length - margin) start = current - currentView.length + margin;
            if (start === null) {
               return currentView;
            }
            start = clamp(start, 0, total - currentView.length);
            if (Math.abs(start - currentView.start) < 0.0001) {
               return currentView;
            }
            return { start, length: currentView.length };
         });
      });
   }, [clock, playing]);
   useEffect(() => {
      // Listen on the whole section so the gutters and pan arrows also pan and zoom.
      const sectionElement = section.current!;
      const wheel = (event: WheelEvent) => {
         event.preventDefault();
         const element = viewport.current!;
         const { duration: total, playing: running } = latest.current;
         if (event.altKey || event.shiftKey || (!event.ctrlKey && Math.abs(event.deltaX) > Math.abs(event.deltaY))) {
            // The pointer already moves the view while it holds the overview.
            if (overviewHold.current) return;
            setView((current) => {
               return {
                  ...current,
                  start: clamp(current.start + ((event.deltaY + event.deltaX) * current.length) / 900, 0, total - current.length),
               };
            });
         } else {
            const rect = element.getBoundingClientRect();
            const fraction = clamp((event.clientX - rect.left) / rect.width, 0, 1);
            const focus = latestDrawn.current.start + fraction * latestDrawn.current.length;
            if (event.deltaY === 0) return;
            const delta = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? element.clientHeight : 1);
            // Mice send one large delta per notch and trackpads many small ones. Notches zoom a fixed step, so speed does not depend on the OS scroll setting. Small deltas zoom per pixel, capped so one event cannot lurch the view.
            const magnitude = Math.abs(delta);
            const exponent = event.ctrlKey
               ? clamp(delta * 0.01, -0.2, 0.2)
               : magnitude >= 60
                 ? Math.sign(delta) * 0.15 * Math.min(magnitude / 100, 3)
                 : Math.sign(delta) * Math.min(magnitude * 0.008, 0.1);
            const hold = overviewHold.current;
            setView((current) => {
               const length = clamp(current.length * Math.exp(exponent), minimumViewLength(total), total);
               return {
                  length,
                  start: hold
                     ? heldViewStart(hold, length, total)
                     : constrainViewStart(focus - fraction * length, length, total, running ? clock.get() : undefined),
               };
            });
         }
      };
      sectionElement.addEventListener("wheel", wheel, { passive: false });
      return () => sectionElement.removeEventListener("wheel", wheel);
   }, [clock]);
   const cancel = useCallback(() => {
      const current = drag.current;
      drag.current = null;
      draftRef.current = null;
      setDraft(null);
      setDragMoved(false);
      onDraft(null);
      if (current) onTrimming(false);
      if (current?.target.hasPointerCapture(current.pointerId)) current.target.releasePointerCapture(current.pointerId);
   }, [onDraft, onTrimming]);
   useEffect(() => {
      const escape = (event: KeyboardEvent) => {
         if (event.key === "Escape") cancel();
      };
      window.addEventListener("keydown", escape);
      return () => window.removeEventListener("keydown", escape);
   }, [cancel]);
   const pointAt = useCallback(
      (clientX: number) => {
         const rect = viewport.current!.getBoundingClientRect();
         // Map against the drawn view so picks match what the eye sees mid-tween.
         return clamp(latestDrawn.current.start + ((clientX - rect.left) / rect.width) * latestDrawn.current.length, 0, duration);
      },
      [duration]
   );
   const scrubTarget = useCallback(
      (clientX: number) => {
         const raw = pointAt(clientX);
         if (!frameLevel) {
            const time = snapping ? snapPlayhead(raw, keyframes, duration) : raw;
            return { time, frame: time };
         }
         // At frame level the frame grid replaces keyframe snapping, since every legal cut sits on it.
         const time = restingTime(raw, frames.nearest(raw), frameStep, frames.last, duration);
         // Coming from inside a clip, its end shows the last frame that is kept.
         const side = raw < time && document.clips.some((clip) => clip.end === time) ? ("end" as const) : ("start" as const);
         return { time, frame: side === "end" ? frames.step(time, -1) : time, side };
      },
      [pointAt, frameLevel, frameStep, frames, duration, snapping, keyframes, document]
   );
   const scrubTo = (clientX: number) => {
      const raw = pointAt(clientX);
      const { time: target, frame, side } = scrubTarget(clientX);
      const end = drawn.start + drawn.length;
      // A frame can start just outside the view, which would hide the playhead.
      if (frameLevel && ((raw >= drawn.start && raw <= end) || raw === duration)) {
         const outside = Math.min(0, target - drawn.start) + Math.max(0, target - end);
         if (outside !== 0 && Math.abs(outside) <= frames.end(target) - frames.start(target))
            setView((current) => ({ ...current, start: constrainViewStart(outside < 0 ? target : target - current.length, current.length, duration) }));
      }
      onSeek(target, false, false, side, raw, frame);
   };
   const x = useCallback((point: number) => `${((point - drawn.start) / drawn.length) * 100}%`, [drawn.start, drawn.length]);
   const startDrag = useCallback(
      (event: ReactPointerEvent<HTMLButtonElement>, id: string, side: "start" | "end") => {
         if (event.button !== 0) return;
         event.stopPropagation();
         event.preventDefault();
         if (globalThis.document.activeElement instanceof HTMLElement) globalThis.document.activeElement.blur();
         landing.current = null;
         drag.current = { pointerId: event.pointerId, lastClientX: event.clientX, original: document, id, side, target: event.currentTarget };
         event.currentTarget.setPointerCapture(event.pointerId);
         // Set trimming before seeking: the drag pins the playhead onto the boundary being edited.
         setDragMoved(false);
         onTrimming(true);
         onSelect(id);
         const clip = document.clips.find((item) => item.id === id)!;
         onSeek(clip[side], true, false, side);
      },
      [document, onTrimming, onSelect, onSeek]
   );
   const applyDrag = useCallback(
      (clientX: number) => {
         const current = drag.current;
         if (!current) return;
         current.lastClientX = clientX;
         const raw = pointAt(clientX);
         const original = current.original.clips.find((clip) => clip.id === current.id)!;
         const time = resolveBoundary(current.original, current.id, current.side, frameLevel ? frames.nearest(raw) : raw, {
            duration,
            frameStep: frames.floor(original, current.side),
            snapping: frameLevel ? false : snapping,
            keyframes,
         });
         const next = trimClip(current.original, current.id, current.side, time, duration);
         const after = next.clips.find((clip) => clip.id === current.id)![current.side];
         if (after !== original[current.side]) setDragMoved(true);
         draftRef.current = next;
         setDraft(next);
         onDraft(next);
         onSeek(after, true, false, current.side);
      },
      [pointAt, frameLevel, frames, duration, snapping, keyframes, onDraft, onSeek]
   );
   const applyPan = (clientX: number) => {
      const active = panning.current;
      if (!active) return;
      const width = viewportWidth || viewport.current!.getBoundingClientRect().width;
      setView({
         length: active.length,
         start: clamp(active.start - ((clientX - active.x) * active.length) / width, 0, duration - active.length),
      });
   };
   const release = () => {
      setPanActive(false);
      panning.current = null;
      scrubbing.current = null;
      pressScrub.current = null;
   };
   const moveDrag = useCallback(
      (event: ReactPointerEvent<HTMLButtonElement>) => {
         const current = drag.current;
         if (!current || current.pointerId !== event.pointerId) return;
         applyDrag(event.clientX);
      },
      [applyDrag]
   );
   const endDrag = useCallback(
      (event: ReactPointerEvent<HTMLButtonElement>) => {
         if (drag.current?.pointerId !== event.pointerId) return;
         const current = drag.current;
         // Decoding can skip the final move event, so apply the release point.
         if (event.clientX !== current.lastClientX) applyDrag(event.clientX);
         const next = draftRef.current;
         landing.current = next && { id: current.id, side: current.side };
         drag.current = null;
         draftRef.current = null;
         setDraft(null);
         setDragMoved(false);
         onTrimming(false);
         if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
         if (next) onCommit(next);
         else onSeek(current.original.clips.find((clip) => clip.id === current.id)![current.side], true, false, current.side);
         onDraft(null);
      },
      [applyDrag, onDraft, onTrimming, onCommit, onSeek]
   );
   const fadeScale = drawn.length * 0.04;
   const leftFade = clamp(drawn.start / fadeScale, 0, 1) * 44;
   const rightFade = clamp((duration - drawn.start - drawn.length) / fadeScale, 0, 1) * 44;
   const leftStop = leftFade > 0.5 ? Math.min(leftFade, viewportWidth / 2) : 0;
   const rightStop = rightFade > 0.5 ? Math.min(rightFade, viewportWidth / 2) : 0;
   const endKeyboardGesture = useCallback(() => {
      keyboardGesture.current = null;
   }, []);
   // Memoized so playback does not re-render the clips.
   const track = useMemo(
      () => (
         <div className="timeline-track" data-carved={presence.carved || undefined}>
            <div className="excluded-track" />
            {presence.seams.map((seam) => (
               <span
                  key={seam.time}
                  data-time={seam.time}
                  className="merging-seam"
                  aria-hidden="true"
                  style={{ left: x(seam.time), "--clip-color": clipColor(seam.color) } as CSSProperties}
                  onAnimationEnd={() => setPresence((current) => ({ ...current, seams: current.seams.filter((item) => item !== seam) }))}
               />
            ))}
            {presence.exiting.map((exit) => {
               const { clip, part } = exit;
               return (
                  <div
                     key={`${clip.id}:${clip.start}`}
                     className={`clip-range leaving${part ? "" : " selected"}`}
                     aria-hidden="true"
                     style={
                        {
                           left: x(clip.start),
                           width: `${((clip.end - clip.start) / drawn.length) * 100}%`,
                           "--clip-color": clipColor(clip.color),
                        } as CSSProperties
                     }
                     onAnimationEnd={(event) => {
                        if (event.animationName === "clip-leave")
                           setPresence((current) => ({ ...current, exiting: current.exiting.filter((item) => item !== exit) }));
                     }}
                  >
                     <span className="clip-sides" />
                     <span className="trim-handle start">
                        <span />
                     </span>
                     <span className="trim-handle end">
                        <span />
                     </span>
                     {waveform && <LiftedWaveform waveform={waveform} clip={clip} leaving />}
                  </div>
               );
            })}
            {shownClips.map(({ clip, index }) => {
               const draggingHere = dragging?.id === clip.id;
               const displayed = drawnClips[index] ?? clip;
               const entering = !presence.flashes.has(clip.id) && presence.entering.includes(clip.id);
               const start = edgeId === clip.id && edgeSide === "start" ? drawEdge : displayed.start;
               const end = edgeId === clip.id && edgeSide === "end" ? drawEdge : displayed.end;
               const width = (end - start) * pxPerSecond;
               const sliver = pxPerSecond > 0 && width < 10;
               // The middle closes gradually, until the two sides meet at 10px.
               const middle = clamp((width - 10) / 6, 0, 1);
               return (
                  <div
                     key={clip.id}
                     data-clip-id={clip.id}
                     data-compact={width < 40}
                     data-sliver={sliver}
                     data-lifted={draggingHere && dragMoved}
                     className={`clip-range ${clip.id === visible.selectedId ? "selected" : ""}${presence.flashes.has(clip.id) ? " flash" : entering ? " entering" : ""}`}
                     onAnimationEnd={(event) => {
                        if (event.target !== event.currentTarget || !["clip-flash", "clip-enter"].includes(event.animationName)) return;
                        setPresence((current) => {
                           const flashes = new Map(current.flashes);
                           flashes.delete(clip.id);
                           return { ...current, flashes, entering: current.entering.filter((id) => id !== clip.id) };
                        });
                     }}
                     onPointerMove={(event) => {
                        if (drag.current) return;
                        const rect = event.currentTarget.getBoundingClientRect();
                        const side = event.clientX < rect.left + rect.width / 2 ? "start" : "end";
                        if (hoveredEdge?.id !== clip.id || hoveredEdge.side !== side) setHoveredEdge({ id: clip.id, side });
                     }}
                     onPointerLeave={() => setHoveredEdge(null)}
                     style={
                        {
                           left: x(start),
                           width: `${((end - start) / drawn.length) * 100}%`,
                           "--edge-limit": pxPerSecond > 0 ? `${Math.max(2, width / (2 + middle))}px` : undefined,
                           "--edge-radius": pxPerSecond > 0 ? `${3 * middle}px` : undefined,
                           "--clip-color": clipColor(clip.color),
                        } as CSSProperties
                     }
                  >
                     <span className="clip-sides" />
                     {entering && waveform && <LiftedWaveform waveform={waveform} clip={clip} />}
                     {(["start", "end"] as const).map((side) => (
                        <button
                           key={side}
                           className={`trim-handle ${side}${draggingHere && dragging?.side === side ? " dragging" : ""}${!draggingHere && hoveredEdge?.id === clip.id && hoveredEdge.side === side ? " nearby" : ""}${presence.flashes.get(clip.id)?.includes(side) ? " split-edge" : ""}`}
                           role="slider"
                           data-adjacent={
                              side === "start"
                                 ? clip.start - (visible.clips[index - 1]?.end ?? -Infinity) <= frameStep
                                 : (visible.clips[index + 1]?.start ?? Infinity) - clip.end <= frameStep
                           }
                           aria-label={`Clip ${index + 1} ${side}`}
                           aria-valuemin={side === "start" ? (visible.clips[index - 1]?.end ?? 0) : Math.min(clip.end, clip.start + minClipLength(frameStep))}
                           aria-valuemax={
                              side === "end" ? (visible.clips[index + 1]?.start ?? duration) : Math.max(clip.start, clip.end - minClipLength(frameStep))
                           }
                           aria-valuenow={clip[side]}
                           aria-valuetext={formatTime(clip[side])}
                           onPointerDown={(event) => startDrag(event, clip.id, side)}
                           onClick={(event) => {
                              if (event.detail === 0) {
                                 onSelect(clip.id);
                                 onSeek(clip[side], true, false, side);
                              }
                           }}
                           onPointerMove={moveDrag}
                           onPointerUp={endDrag}
                           onPointerCancel={cancel}
                           onLostPointerCapture={() => {
                              if (drag.current) cancel();
                           }}
                           data-press-ignore
                           onKeyUp={endKeyboardGesture}
                           onBlur={endKeyboardGesture}
                           onKeyDown={(event) => {
                              if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && !event.altKey && !event.ctrlKey && !event.metaKey) {
                                 event.preventDefault();
                                 event.stopPropagation();
                                 const direction = event.key === "ArrowLeft" ? -1 : 1;
                                 const target = stepBoundary(document, clip.id, side, direction, {
                                    duration,
                                    frameStep: frames.floor(clip, side),
                                    snapping: snapping && !frameLevel,
                                    keyframes,
                                    step: event.shiftKey ? 1 : Math.abs(frames.step(clip[side], direction) - clip[side]),
                                 });
                                 const next = trimClip(document, clip.id, side, target, duration);
                                 keyboardGesture.current ??= crypto.randomUUID();
                                 onCommit(next, keyboardGesture.current);
                                 onSeek(next.clips.find((item) => item.id === clip.id)![side], true, false, side);
                              }
                           }}
                        >
                           <span />
                        </button>
                     ))}
                  </div>
               );
            })}
            {waveform && (
               <TimelineWaveform
                  selectedId={visible.selectedId}
                  waveform={waveform}
                  clips={drawnClips}
                  from={drawn.start}
                  to={drawn.start + drawn.length}
                  width={viewportWidth}
                  dragging={edgeId && edgeSide ? { id: edgeId, side: edgeSide } : null}
                  drawEdge={drawEdge}
                  duration={duration}
               />
            )}
         </div>
      ),
      [
         visible,
         shownClips,
         drawnClips,
         presence,
         hoveredEdge,
         snapping,
         pxPerSecond,
         drawn.start,
         drawn.length,
         frameStep,
         frames,
         frameLevel,
         duration,
         document,
         waveform,
         viewportWidth,
         onSelect,
         onCommit,
         onSeek,
         dragging,
         dragMoved,
         edgeId,
         edgeSide,
         drawEdge,
         keyframes,
         cancel,
         startDrag,
         moveDrag,
         endDrag,
         endKeyboardGesture,
         x,
      ]
   );
   // Edges fade with a mask on the viewport, not overlays, so the ruler, handles, and playhead all fade regardless of stacking.
   const px = (value: number) => `${+value.toFixed(2)}px`;
   let edgeMask: string | undefined;
   if (leftStop || rightStop) {
      const stops: string[] = [];
      if (leftStop) stops.push(`rgba(0,0,0,0) ${px(leftStop * 0.18)}`, `#000 ${px(leftStop)}`);
      stops.push(rightStop ? `#000 calc(100% - ${px(rightStop)})` : "#000");
      if (rightStop) stops.push(`rgba(0,0,0,0) calc(100% - ${px(rightStop * 0.18)})`);
      edgeMask = `linear-gradient(to right, ${stops.join(", ")})`;
   }
   return (
      <section className="timeline-section" aria-label="Clip timeline" ref={section}>
         <div
            className={`timeline-viewport${panActive ? " panning" : ""}`}
            ref={viewport}
            style={edgeMask ? { WebkitMaskImage: edgeMask, maskImage: edgeMask } : undefined}
            onPointerMove={(event) => {
               const pan = panning.current;
               if (pan?.pointerId === event.pointerId) {
                  applyPan(event.clientX);
                  return;
               }
               if (pressScrub.current === event.pointerId) {
                  pressScrub.current = null;
                  scrubbing.current = event.pointerId;
               }
               if (scrubbing.current === event.pointerId) scrubTo(event.clientX);
            }}
            onPointerDown={(event) => {
               if (event.button === 1) {
                  setPanActive(true);
                  event.preventDefault();
                  // Pin the target length, not the smoothed one, or a mid-tween zoom level would freeze.
                  panning.current = { pointerId: event.pointerId, x: event.clientX, start: drawn.start, length: view.length };
                  event.currentTarget.setPointerCapture(event.pointerId);
                  return;
               }
               if (event.button !== 0) return;
               event.preventDefault();
               if (globalThis.document.activeElement instanceof HTMLElement) globalThis.document.activeElement.blur();
               pressScrub.current = event.pointerId;
               landing.current = null;
               event.currentTarget.setPointerCapture(event.pointerId);
               scrubTo(event.clientX);
            }}
            onPointerUp={(event) => {
               // Apply the release position in case the final move was not delivered.
               if (scrubbing.current === event.pointerId) scrubTo(event.clientX);
               release();
               if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
            }}
            onPointerCancel={release}
            onLostPointerCapture={release}
            onContextMenu={(event) => {
               event.preventDefault();
               if (drag.current || scrubbing.current !== null) return;
               // The menu acts at the playhead, so bring it to the spot that was clicked first.
               scrubTo(event.clientX);
               onContextMenu({ x: event.clientX, y: event.clientY });
            }}
            onAuxClick={(event) => {
               if (event.button === 1) event.preventDefault();
            }}
         >
            <TimelineRuler
               start={drawn.start}
               length={drawn.length}
               pxPerSecond={pxPerSecond}
               chipWidth={chipWidth}
               fadeStart={leftStop > 0}
               fadeEnd={rightStop > 0}
            />
            {(snapping || tickExit) && (
               <KeyframeRuler
                  keyframes={keyframes}
                  start={drawn.start}
                  length={drawn.length}
                  pxPerSecond={pxPerSecond}
                  frameStep={frameStep}
                  duration={duration}
                  arriveFrom={pop?.time ?? null}
                  leaveFrom={snapping ? null : (tickExit?.time ?? null)}
               />
            )}
            {track}
            {endCard && <EndCardMark range={endCard} clips={visible.clips} x={x} pxPerSecond={pxPerSecond} />}
            {skimmer && (
               <SkimLine
                  viewport={viewport}
                  skimmer={skimmer}
                  start={drawn.start}
                  length={drawn.length}
                  width={viewportWidth}
                  disabled={playing || !!dragging}
                  targetAt={scrubTarget}
               />
            )}
            <TimelinePlayhead
               clock={clock}
               clips={visible.clips}
               frames={frames}
               duration={duration}
               frameStep={frameStep}
               playing={playing}
               drawnStart={drawnStart}
               drawnLength={drawnLength}
               dragging={!!edge}
               dragBoundary={edge ? dragDrawTime : null}
               dragKey={edge ? `${edge.id}:${edge.side}` : null}
               dragSide={edge?.side ?? null}
               dragMoved={dragMoved}
               pxPerSecond={pxPerSecond}
               scrubbingRef={scrubbing}
               dragRef={drag}
            />
            {dragging &&
               dragMoved &&
               (() => {
                  // Up close, show frames: a timestamp rounds away the frames being counted.
                  const dragged = visible.clips.find((clip) => clip.id === dragging.id);
                  if (!dragged) return null;
                  const original = dragging.original.clips.find((item) => item.id === dragging.id);
                  const delta = dragged.end - dragged.start - (original ? original.end - original.start : 0);
                  const moved = original ? frames.count(original[dragging.side], dragged[dragging.side]) : 0;
                  const percent = clamp(((drawEdge - drawn.start) / drawn.length) * 100, 4, 96);
                  return (
                     <div className="drag-duration" style={{ left: `${percent}%` }} aria-hidden="true">
                        {delta < -timeEpsilon ? "−" : "+"}
                        {frameLevel ? `${moved} ${moved === 1 ? "frame" : "frames"}` : formatTime(Math.abs(delta))}
                     </div>
                  );
               })()}
         </div>
         <div className="timeline-handle-directions" aria-hidden="true">
            {shownClips.flatMap(({ clip }) =>
               (["start", "end"] as const).map((side) => {
                  const held = dragging?.id === clip.id && dragging.side === side;
                  const start = edgeId === clip.id && edgeSide === "start" ? drawEdge : clip.start;
                  const end = edgeId === clip.id && edgeSide === "end" ? drawEdge : clip.end;
                  const point = side === "start" ? start : end;
                  const onScreen = point >= drawn.start && point <= drawn.start + drawn.length;
                  const active = onScreen && (held || (!dragging && hoveredEdge?.id === clip.id && hoveredEdge.side === side));
                  // Direction cues fade in as the clip shrinks from 28px to 16px, where its handles start to touch.
                  const width = (end - start) * pxPerSecond;
                  const cap = clamp((28 - width) / 12, 0, 1);
                  return (
                     <span
                        key={`${clip.id}:${side}`}
                        className={`handle-direction ${side}${active ? " active" : ""}`}
                        style={
                           {
                              left: side === "start" ? x(start) : `max(${x(end)}, ${x(start)} + 2px)`,
                              "--clip-color": clipColor(clip.color),
                              "--direction-cap": cap,
                           } as CSSProperties
                        }
                     >
                        <FontAwesomeIcon icon={side === "start" ? faCaretLeft : faCaretRight} />
                     </span>
                  );
               })
            )}
         </div>
         <TimelineOverview
            clips={visible.clips}
            clock={clock}
            frames={frames}
            duration={duration}
            start={drawn.start}
            length={drawn.length}
            hold={overviewHold}
            onMove={() => {
               const hold = overviewHold.current!;
               setView((current) => ({ ...current, start: heldViewStart(hold, current.length, duration) }));
            }}
         />
         <div className="timeline-pan-arrow left" style={{ opacity: drawn.start > 0.001 ? 1 : 0 }}>
            <IconButton
               icon={faChevronLeft}
               label="Pan timeline left"
               disabled={view.start <= 0}
               onClick={() => setView((current) => ({ ...current, start: Math.max(0, current.start - current.length * 0.25) }))}
            />
         </div>
         <div className="timeline-pan-arrow right" style={{ opacity: drawn.start + drawn.length < duration - 0.001 ? 1 : 0 }}>
            <IconButton
               icon={faChevronRight}
               label="Pan timeline right"
               disabled={view.start + view.length >= duration - 0.001}
               onClick={() => setView((current) => ({ ...current, start: Math.min(duration - current.length, current.start + current.length * 0.25) }))}
            />
         </div>
      </section>
   );
}
