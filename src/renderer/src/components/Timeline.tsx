import { constrainViewStart, frameLevelActive, minimumViewLength, quantizeToFrame, visibleKeyframes, zoomLength } from "../editor/timelineView";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, PointerEvent as ReactPointerEvent, RefObject } from "react";
import type { EditDocument } from "../editor/model";
import type { Clip } from "../../../shared/types";
import { clipChanges } from "../editor/clipChanges";
import { clipColor } from "../editor/colors";
import { trimClip, minClipLength, timeEpsilon } from "../editor/model";
import type { PlaybackClock } from "../playback/clock";
import { useClock } from "../playback/clock";
import { clamp, formatTime } from "../../../shared/time";
import { resolveBoundary, snapPlayhead, stepBoundary } from "../editor/navigation";
import { IconButton } from "./Controls";
import { SkimLine } from "../skim/SkimView";
import type { Skimmer } from "../skim/skimmer";
import { pointerSmoothingMs, useSmoothValue } from "../lib/motion";
import { useTimelineMotion } from "../lib/timelineMotion";
import { useClipMotion } from "../lib/clipMotion";
import type { Waveform } from "../lib/waveform";
import type { WaveformView, WaveformWindow } from "../lib/waveform-renderer";
import { faCaretLeft, faCaretRight, faChevronLeft, faChevronRight } from "@fortawesome/free-solid-svg-icons";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";

// Fixed ruler steps keep a tick's time the same while zooming and panning.
const RULER_STEPS = Array.from({ length: 25 }, (_, index) => 0.125 * 2 ** index);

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
   snapping: boolean;
   playing: boolean;
   trimAnimating: boolean;
   waveform: Waveform | null;
   onSelect: (id: string) => void;
   onCommit: (document: EditDocument, group?: string) => void;
   // Pass the raw pointer time as `hover`, so boundary picks know which side the pointer is on.
   onSeek: (time: number, preservePriority?: boolean, glide?: boolean, side?: "start" | "end", hover?: number) => void;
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
/** Keyframe ticks appear in a wave from the playhead at this many px per second, capped at the given spread. */
const keyframeWaveSpeed = 3200;
const keyframeWaveMs = 380;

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
   snapping,
   playing,
   trimAnimating,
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
      exiting: [] as { clip: Clip; index: number }[],
      flashes: new Map<string, ("start" | "end")[]>(),
      seams: [] as { time: number; color: number }[],
      feedback: null as ReturnType<typeof clipChanges> | null,
   });
   if (presence.clips !== document.clips) {
      const kept = new Set(document.clips.map((clip) => clip.id));
      const changes = clipChanges(presence.clips, document.clips);
      setPresence({
         clips: document.clips,
         entering: [...new Set([...presence.entering.filter((id) => kept.has(id)), ...changes.entering])],
         flashes: new Map([...presence.flashes].filter(([id]) => kept.has(id)).concat([...changes.flashes])),
         seams: [...presence.seams.filter((seam) => !changes.seams.some((next) => next.time === seam.time)), ...changes.seams],
         exiting: [...presence.exiting.filter(({ clip }) => !kept.has(clip.id)), ...changes.exiting],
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
            if (animation instanceof CSSAnimation && ["clip-flash", "clip-enter", "split-edge"].includes(animation.animationName)) {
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
   // Clip-moved feedback waits for a real boundary change, so grabbing a handle alone shows nothing.
   const [dragMoved, setDragMoved] = useState(false);
   const scrubbing = useRef<number | null>(null);
   const [panActive, setPanActive] = useState(false);
   const panning = useRef<{ pointerId: number; x: number; start: number; length: number } | null>(null);
   const pressScrub = useRef<number | null>(null);
   const latest = useRef({ view, duration, playing });
   const latestDrawn = useRef({ start: 0, length: duration });
   // The loading screen draws the same timeline, so its width gives the first frame the right handles.
   const [viewportWidth, setViewportWidth] = useState(() => window.document.querySelector(".timeline-viewport")?.clientWidth ?? 0);
   const [chipWidth, setChipWidth] = useState(0);
   // Middle-button panning stays 1:1. Every other view change chases its target.
   const drawn = useTimelineMotion(view, {
      duration,
      playing,
      time: previewTime,
      pointer: panning.current !== null || drag.current !== null || scrubbing.current !== null,
      immediate: () => panning.current !== null,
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
   // The playhead leaf mirrors this follower, so the edge and the playhead line cannot drift apart.
   const dragDrawTime = useSmoothValue(dragging ? visible.clips.find((clip) => clip.id === dragging.id)![dragging.side] : 0, {
      ...(dragging ? { follow: pointerSmoothingMs } : { duration: 170 }),
      snap: () => playing && !!dragging,
      key: dragging ? "drag:" + dragging.id + ":" + dragging.side : "idle",
   });
   const drawEdge = dragging ? dragDrawTime : 0;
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
   const keyframeView = useMemo(() => visibleKeyframes(keyframes, drawn.start, drawn.length, pxPerSecond), [keyframes, drawn.start, drawn.length, pxPerSecond]);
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
            if (start >= current.start && end <= current.start + current.length) return current;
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
         if (scrubbing.current !== null || drag.current || panning.current || current === lastPanTime.current) return;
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
            setView((current) => {
               const length = clamp(current.length * Math.exp(exponent), minimumViewLength(total), total);
               return {
                  length,
                  start: constrainViewStart(focus - fraction * length, length, total, running ? clock.get() : undefined),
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
         // At frame level the frame grid replaces keyframe snapping, since every legal cut sits on it.
         if (frameLevel) return quantizeToFrame(raw, frameStep, 0, duration);
         return snapping ? snapPlayhead(raw, keyframes, duration) : raw;
      },
      [pointAt, frameLevel, frameStep, duration, snapping, keyframes]
   );
   const x = useCallback((point: number) => `${((point - drawn.start) / drawn.length) * 100}%`, [drawn.start, drawn.length]);
   const startDrag = useCallback(
      (event: ReactPointerEvent<HTMLButtonElement>, id: string, side: "start" | "end") => {
         if (event.button !== 0) return;
         event.stopPropagation();
         event.preventDefault();
         if (globalThis.document.activeElement instanceof HTMLElement) globalThis.document.activeElement.blur();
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
         const time = resolveBoundary(current.original, current.id, current.side, frameLevel ? quantizeToFrame(raw, frameStep, 0, duration) : raw, {
            duration,
            frameStep,
            snapping: frameLevel ? false : snapping,
            keyframes,
         });
         const next = trimClip(current.original, current.id, current.side, time, duration);
         const after = next.clips.find((clip) => clip.id === current.id)![current.side];
         if (after !== current.original.clips.find((clip) => clip.id === current.id)![current.side]) setDragMoved(true);
         draftRef.current = next;
         setDraft(next);
         onDraft(next);
         onSeek(after, true, false, current.side);
      },
      [pointAt, frameLevel, frameStep, duration, snapping, keyframes, onDraft, onSeek]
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
   const rulerStep = RULER_STEPS.find((step) => step * pxPerSecond >= 100) ?? RULER_STEPS.at(-1)!;
   const minorStep = rulerStep / 2;
   const minorSpacing = minorStep * pxPerSecond;
   const minorOpacity = clamp((minorSpacing - 50) / 50, 0, 1);
   // Minor-tick labels fade in before the tick turns major, so the switch does not pop.
   const minorLabelOpacity = clamp((minorSpacing - 70) / 30, 0, 1);
   // Labels fade near the centered time chip instead of vanishing, so panning never pops them.
   const chipHalf = chipWidth / 2;
   const fadeScale = drawn.length * 0.04;
   const leftFade = clamp(drawn.start / fadeScale, 0, 1) * 44;
   const rightFade = clamp((duration - drawn.start - drawn.length) / fadeScale, 0, 1) * 44;
   const leftStop = leftFade > 0.5 ? Math.min(leftFade, viewportWidth / 2) : 0;
   const rightStop = rightFade > 0.5 ? Math.min(rightFade, viewportWidth / 2) : 0;
   // The memoized ruler and track keep playback from re-rendering the Timeline.
   const ruler = useMemo(() => {
      const labelFade = (point: number) => {
         if (chipHalf <= 0) return 1;
         const distance = Math.abs(point - (drawn.start + drawn.length / 2)) * pxPerSecond;
         return clamp((distance - chipHalf) / 14, 0, 1);
      };
      const tickAlign = (point: number) => {
         const percent = ((point - drawn.start) / drawn.length) * 100;
         return leftStop === 0 && percent < 2 ? " edge-start" : rightStop === 0 && percent > 98 ? " edge-end" : "";
      };
      const rulerMarks = (() => {
         if (pxPerSecond <= 0) return { major: [], minor: [] as number[] };
         const first = Math.ceil((drawn.start - 0.0001) / rulerStep) * rulerStep;
         const major: number[] = [];
         for (let point = first; point <= drawn.start + drawn.length; point += rulerStep) major.push(+point.toFixed(6));
         const minor: number[] = [];
         if (minorOpacity > 0) {
            const minorFirst = Math.ceil((drawn.start - 0.0001) / minorStep) * minorStep;
            for (let point = minorFirst; point <= drawn.start + drawn.length; point += minorStep) {
               if (Math.abs(point / rulerStep - Math.round(point / rulerStep)) > 0.001) minor.push(+point.toFixed(6));
            }
         }
         return { major, minor };
      })();
      return (
         <div className="timeline-ruler" aria-hidden="true">
            {rulerMarks.major.map((point) => (
               <span key={point} className={`ruler-tick major${tickAlign(point)}`} style={{ left: `${Math.round((point - drawn.start) * pxPerSecond)}px` }}>
                  <em style={{ opacity: labelFade(point) }}>{formatTime(point, rulerStep < 1 ? 2 : 0)}</em>
               </span>
            ))}
            {rulerMarks.minor.map((point) => (
               <span
                  key={point}
                  className={`ruler-tick minor${tickAlign(point)}`}
                  style={{ left: `${Math.round((point - drawn.start) * pxPerSecond)}px`, opacity: minorOpacity }}
               >
                  {minorLabelOpacity > 0 && <em style={{ opacity: labelFade(point) * minorLabelOpacity }}>{formatTime(point, minorStep < 1 ? 2 : 0)}</em>}
               </span>
            ))}
         </div>
      );
   }, [pxPerSecond, rulerStep, minorStep, minorOpacity, minorLabelOpacity, drawn.start, drawn.length, chipHalf, leftStop, rightStop]);
   const keyframeLayer = useMemo(
      () =>
         (snapping || tickExit) && (
            <div className="keyframe-ruler" aria-hidden="true">
               {(() => {
                  // The first and last frames are always keyframes in practice, so marking them says nothing.
                  const edge = Math.max(frameStep, 0.0001);
                  const ticks = keyframeView.ticks.filter((point) => point >= edge / 2 && point <= duration - edge * 1.5);
                  const wave = (point: number, origin: number) =>
                     pxPerSecond > 0 ? Math.round(Math.min((Math.abs(point - origin) * pxPerSecond) / keyframeWaveSpeed, keyframeWaveMs / 1000) * 1000) : 0;
                  const leaving = !snapping && tickExit;
                  // Both waves start at the playhead, so ticks leave in the order they arrived.
                  return ticks.map((point) => {
                     const delay = leaving ? wave(point, leaving.time) : pop ? wave(point, pop.time) : null;
                     return (
                        <i
                           key={point}
                           className={`keyframe-tick${pop ? " pop" : ""}${leaving ? " leaving" : ""}`}
                           style={
                              {
                                 left: `${Math.round((point - drawn.start) * pxPerSecond)}px`,
                                 opacity: keyframeView.opacity,
                                 "--kf-o": keyframeView.opacity,
                                 ...(delay !== null ? { "--pop-delay": `${delay}ms` } : {}),
                              } as CSSProperties
                           }
                        />
                     );
                  });
               })()}
            </div>
         ),
      [snapping, tickExit, keyframeView, pop, pxPerSecond, drawn.start, frameStep, duration]
   );
   const track = useMemo(
      () => (
         <div className="timeline-track">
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
            {presence.exiting.map(({ clip, index }) => (
               <div
                  key={clip.id}
                  className="clip-range selected leaving"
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
                        setPresence((current) => ({ ...current, exiting: current.exiting.filter((item) => item.clip.id !== clip.id) }));
                  }}
               >
                  <span className="clip-number">{String(index + 1).padStart(2, "0")}</span>
                  <span className="clip-sides" />
                  <span className="trim-handle start" />
                  <span className="trim-handle end" />
               </div>
            ))}
            {shownClips.map(({ clip, index }) => {
               const draggingHere = dragging?.id === clip.id;
               const displayed = drawnClips[index] ?? clip;
               const start = draggingHere && dragging!.side === "start" ? drawEdge : displayed.start;
               const end = draggingHere && dragging!.side === "end" ? drawEdge : displayed.end;
               return (
                  <div
                     key={clip.id}
                     data-clip-id={clip.id}
                     data-compact={(end - start) * pxPerSecond < 40}
                     data-sliver={pxPerSecond > 0 && (end - start) * pxPerSecond < 10}
                     className={`clip-range ${clip.id === visible.selectedId ? "selected" : ""}${presence.flashes.has(clip.id) ? " flash" : presence.entering.includes(clip.id) ? " entering" : ""}`}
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
                           "--edge-limit": pxPerSecond > 0 ? `${((end - start) * pxPerSecond) / 3}px` : undefined,
                           "--clip-color": clipColor(clip.color),
                        } as CSSProperties
                     }
                  >
                     <span className="clip-number" aria-hidden="true">
                        {String(index + 1).padStart(2, "0")}
                     </span>
                     <span className="clip-sides" />
                     {(["start", "end"] as const).map((side) => (
                        <button
                           key={side}
                           className={`trim-handle ${side}${draggingHere && dragging?.side === side ? " dragging" : ""}${hoveredEdge?.id === clip.id && hoveredEdge.side === side ? " nearby" : ""}${presence.flashes.get(clip.id)?.includes(side) ? " split-edge" : ""}`}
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
                           onKeyUp={() => {
                              keyboardGesture.current = null;
                           }}
                           onBlur={() => {
                              keyboardGesture.current = null;
                           }}
                           onKeyDown={(event) => {
                              if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && !event.altKey && !event.ctrlKey && !event.metaKey) {
                                 event.preventDefault();
                                 event.stopPropagation();
                                 const direction = event.key === "ArrowLeft" ? -1 : 1;
                                 const target = stepBoundary(document, clip.id, side, direction, {
                                    duration,
                                    frameStep,
                                    snapping: snapping && !frameLevel,
                                    keyframes,
                                    step: event.shiftKey ? 1 : frameStep,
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
                  dragging={dragging}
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
         frameLevel,
         duration,
         document,
         waveform,
         viewportWidth,
         onSelect,
         onCommit,
         onSeek,
         dragging,
         drawEdge,
         keyframes,
         cancel,
         startDrag,
         moveDrag,
         endDrag,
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
               if (scrubbing.current === event.pointerId) onSeek(scrubTarget(event.clientX), false, false, undefined, pointAt(event.clientX));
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
               event.currentTarget.setPointerCapture(event.pointerId);
               onSeek(scrubTarget(event.clientX), false, false, undefined, pointAt(event.clientX));
            }}
            onPointerUp={(event) => {
               // Apply the release position in case the final move was not delivered.
               if (scrubbing.current === event.pointerId) onSeek(scrubTarget(event.clientX), false, false, undefined, pointAt(event.clientX));
               setPanActive(false);
               panning.current = null;
               scrubbing.current = null;
               pressScrub.current = null;
               if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
            }}
            onPointerCancel={() => {
               setPanActive(false);
               panning.current = null;
               scrubbing.current = null;
               pressScrub.current = null;
            }}
            onLostPointerCapture={() => {
               setPanActive(false);
               panning.current = null;
               scrubbing.current = null;
               pressScrub.current = null;
            }}
            onContextMenu={(event) => {
               event.preventDefault();
               if (drag.current || scrubbing.current !== null) return;
               // The menu acts at the playhead, so bring it to the spot that was clicked first.
               onSeek(scrubTarget(event.clientX), false, false, undefined, pointAt(event.clientX));
               onContextMenu({ x: event.clientX, y: event.clientY });
            }}
            onAuxClick={(event) => {
               if (event.button === 1) event.preventDefault();
            }}
         >
            {ruler}
            {keyframeLayer}
            {track}
            {skimmer && (
               <SkimLine
                  viewport={viewport}
                  skimmer={skimmer}
                  start={drawn.start}
                  length={drawn.length}
                  width={viewportWidth}
                  disabled={playing || !!dragging}
                  timeAt={scrubTarget}
               />
            )}
            <TimelinePlayhead
               clock={clock}
               duration={duration}
               frameStep={frameStep}
               playing={playing}
               drawnStart={drawnStart}
               drawnLength={drawnLength}
               dragging={!!dragging}
               dragBoundary={dragging ? dragDrawTime : null}
               dragKey={dragging ? `${dragging.id}:${dragging.side}` : null}
               dragMoved={dragMoved}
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
                  const frames = Math.round(Math.abs(delta) / frameStep);
                  const percent = clamp(((drawEdge - drawn.start) / drawn.length) * 100, 4, 96);
                  return (
                     <div className="drag-duration" style={{ left: `${percent}%` }} aria-hidden="true">
                        {delta < -timeEpsilon ? "−" : "+"}
                        {frameLevel ? `${frames} ${frames === 1 ? "frame" : "frames"}` : formatTime(Math.abs(delta))}
                     </div>
                  );
               })()}
         </div>
         <div className="timeline-handle-directions" aria-hidden="true">
            {shownClips.flatMap(({ clip }) =>
               (["start", "end"] as const).map((side) => {
                  const held = dragging?.id === clip.id && dragging.side === side;
                  const point = held ? drawEdge : clip[side];
                  const onScreen = point >= drawn.start && point <= drawn.start + drawn.length;
                  const active = onScreen && (held || (!dragging && hoveredEdge?.id === clip.id && hoveredEdge.side === side));
                  // Direction cues fade in as the clip shrinks from 28px to 16px, where its handles start to touch.
                  const width =
                     ((dragging?.id === clip.id && dragging.side === "start" ? drawEdge : clip.start) -
                        (dragging?.id === clip.id && dragging.side === "end" ? drawEdge : clip.end)) *
                     -pxPerSecond;
                  const cap = clamp((28 - width) / 12, 0, 1);
                  return (
                     <span
                        key={`${clip.id}:${side}`}
                        className={`handle-direction ${side}${active ? " active" : ""}`}
                        style={{ left: x(point), "--clip-color": clipColor(clip.color), "--direction-cap": cap } as CSSProperties}
                     >
                        <FontAwesomeIcon icon={side === "start" ? faCaretLeft : faCaretRight} />
                     </span>
                  );
               })
            )}
         </div>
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
// Peak reduction and drawing run in a worker, so React only sends geometry when it changes.
function TimelineWaveform({
   waveform,
   clips,
   from,
   to,
   width,
   dragging,
   drawEdge,
   duration,
   selectedId,
}: {
   selectedId: string | null;
   duration: number;
   waveform: Waveform;
   clips: Clip[];
   from: number;
   to: number;
   width: number;
   dragging: Drag | null;
   drawEdge: number;
}) {
   const container = useRef<HTMLDivElement>(null);
   const ratio = window.devicePixelRatio || 1;
   const pixelsPerSecond = width / (to - from);
   const px = pixelsPerSecond * ratio;
   // Room on both sides keeps the edges filled while a pan or zoom waits for the next picture.
   const margin = Math.round(width * ratio * 0.25);
   const first = Math.floor(from * px) - margin;
   const columns = Math.ceil(width * ratio) + 2 * margin + 1;
   const inset = (2 * ratio) / px;
   const corner = 11 * ratio;
   const shapes = clips.flatMap((clip, index) => {
      const side = dragging?.id === clip.id ? dragging.side : null;
      // Starts under the outline, so it never shows past the clip's rounded corners.
      const from = (side === "start" ? drawEdge : clip.start) + inset;
      const to = (side === "end" ? drawEdge : clip.end) - inset;
      if (to <= from || (!side && (to * px < first || from * px > first + columns))) return [];
      // A dragged side is drawn up to its neighbor and cut at the handle, so the audio keeps up with the pointer.
      const reach = {
         from: side === "start" ? (clips[index - 1]?.end ?? 0) : from,
         to: side === "end" ? (clips[index + 1]?.start ?? duration) : to,
      };
      return [{ clip, side, from, to, reach }];
   });
   const view: WaveformView = {
      start: first,
      pixelsPerSecond: px,
      width: columns,
      height: Math.round(36 * ratio),
      reducedMotion: window.matchMedia("(prefers-reduced-motion: reduce)").matches,
      bands: shapes.flatMap(({ clip, side, reach }) => {
         const start = Math.max(first / px, reach.from);
         const end = Math.min((first + columns) / px, reach.to);
         if (end <= start) return [];
         return [
            {
               from: start,
               to: end,
               left: start * px - first,
               width: (end - start) * px,
               corners: [start === reach.from && side !== "start" ? corner : 0, end === reach.to && side !== "end" ? corner : 0],
               color: `oklch(from ${clipColor(clip.color)} var(${clip.id === selectedId ? "--clip-wave-selected" : "--clip-wave"}))`,
               // Keep the reveal visible when hours of recording fit on screen.
               fadeSeconds: (32 * ratio) / px,
            },
         ];
      }),
   };
   const place: WaveformWindow = { from, pixelsPerSecond, width, clips: shapes.map(({ from, to }) => ({ from, to, corners: [corner, corner] })) };
   const latest = useRef({ view, window: place });
   latest.current = { view, window: place };
   useLayoutEffect(() => waveform.attach(container.current!, latest.current.view, latest.current.window), [waveform]);
   useLayoutEffect(() => waveform.update(latest.current.view, latest.current.window));
   return <div ref={container} className="clip-waveform" aria-hidden="true" />;
}
// Playback re-renders only this leaf. While a handle is dragged, it mirrors the drag follower so the playhead and moving edge stay aligned.
function TimelinePlayhead({
   clock,
   duration,
   frameStep,
   playing,
   drawnStart,
   drawnLength,
   dragging,
   dragBoundary,
   dragKey,
   dragMoved,
   scrubbingRef,
   dragRef,
}: {
   clock: PlaybackClock;
   duration: number;
   frameStep: number;
   playing: boolean;
   drawnStart: number;
   drawnLength: number;
   dragging: boolean;
   dragBoundary: number | null;
   dragKey: string | null;
   dragMoved: boolean;
   scrubbingRef: RefObject<number | null>;
   dragRef: RefObject<Drag | null>;
}) {
   const time = useClock(clock);
   // Refs are read during render, which stays fresh because every clock change re-renders this leaf.
   const pointerDriven = scrubbingRef.current !== null || dragRef.current !== null;
   // During playback the playhead snaps to the clock, since a gliding playhead would land after the content it points at.
   // Small jumps snap too, so frame stepping stays 1:1, unless a seek asks to glide.
   const drawTime = useSmoothValue(dragging ? (dragBoundary ?? 0) : time, {
      ...(dragging
         ? { snap: () => true }
         : {
              ...(pointerDriven ? { follow: pointerSmoothingMs } : { duration: 170, jump: Math.max(frameStep * 1.5, 0.05), glide: clock.getGlide }),
              snap: () => playing,
           }),
      key: dragging && dragKey ? "drag:" + dragKey : (scrubbingRef.current ?? "idle"),
   });
   return (
      <>
         {drawTime >= drawnStart && drawTime <= drawnStart + drawnLength && (
            <div className="playhead" data-trimming={dragging && dragMoved} style={{ left: `${((drawTime - drawnStart) / drawnLength) * 100}%` }}>
               <span />
               <i />
            </div>
         )}
         <div className="timeline-time" aria-label="Playback time">
            <time>{formatTime(time)}</time>
            <span>/</span>
            <time>{formatTime(duration)}</time>
         </div>
      </>
   );
}
