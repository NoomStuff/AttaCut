import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent as ReactKeyboardEvent, PointerEvent as ReactPointerEvent, SyntheticEvent } from "react";
import { faCheck, faRotateLeft, faXmark } from "@fortawesome/free-solid-svg-icons";
import { cropStep, sameCrop } from "../../../shared/crop";
import type { Crop } from "../../../shared/editing";
import type { MediaStream } from "../../../shared/media";
import { cropFromStage, cropSize, dragBox, ratioLabel, uprightCrop, wholePicture } from "../editor/cropping";
import type { Box, Grip } from "../editor/cropping";
import { keyboardMode } from "../lib/keyboardMode";
import { stageShape } from "../playback/stage";
import { Button, IconButton } from "./Controls";
import "./CropEditor.css";

const sides = { n: "Top", e: "Right", s: "Bottom", w: "Left" } as const;
const corners = ["nw", "ne", "se", "sw"] as const;
/** How close a drag has to come to a ratio to snap to it, in px on screen. */
const snapPx = 7;
const arrows: Record<string, { x: number; y: number }> = {
   ArrowLeft: { x: -1, y: 0 },
   ArrowRight: { x: 1, y: 0 },
   ArrowUp: { x: 0, y: -1 },
   ArrowDown: { x: 0, y: 1 },
};
const contain = (event: SyntheticEvent) => event.stopPropagation();

export function CropEditor({
   video,
   crop,
   blocked,
   onChange,
   onApply,
   onCancel,
}: {
   video: MediaStream;
   crop: Crop | undefined;
   /** A menu is open and answers Enter and Escape itself. */
   blocked: boolean;
   onChange: (crop: Crop) => void;
   onApply: () => void;
   onCancel: () => void;
}) {
   const whole = wholePicture(video);
   const [draft, setDraft] = useState(crop ?? whole);
   const [dragging, setDragging] = useState(false);
   const picture = useRef<HTMLDivElement>(null);
   const drag = useRef<{ grip: Grip; from: Box; x: number; y: number } | null>(null);
   const shape = stageShape(video);
   const change = (next: Crop) => {
      if (sameCrop(next, draft)) return;
      setDraft(next);
      onChange(next);
   };
   const onStage = (value: Crop): Box => {
      const { x, y, width, height } = uprightCrop(video, value);
      return { x: x * shape.width, y: y * shape.height, width: width * shape.width, height: height * shape.height };
   };
   const box = onStage(draft);
   const press = (event: ReactPointerEvent<HTMLElement>) => {
      event.stopPropagation();
      if (event.button !== 0 || !(event.target instanceof Element)) return;
      const grip = event.target.closest<HTMLElement>("[data-grip]")?.dataset["grip"] as Grip | undefined;
      if (!grip) return;
      event.currentTarget.setPointerCapture(event.pointerId);
      drag.current = { grip, from: box, x: event.clientX, y: event.clientY };
      setDragging(true);
   };
   const move = (event: ReactPointerEvent) => {
      if (!drag.current) return;
      const { grip, from, x, y } = drag.current;
      const scale = shape.width / picture.current!.getBoundingClientRect().width;
      const by = { x: (event.clientX - x) * scale, y: (event.clientY - y) * scale };
      change(cropFromStage(video, dragBox(from, grip, by, shape, snapPx * scale, event.shiftKey)));
   };
   const release = () => {
      drag.current = null;
      setDragging(false);
   };
   /** Arrow keys move the focused side by the smallest step the video allows. */
   const nudge = (grip: Grip) => (event: ReactKeyboardEvent) => {
      const arrow = arrows[event.key];
      if (!arrow || event.ctrlKey || event.metaKey || event.altKey) return;
      event.preventDefault();
      event.stopPropagation();
      const step = cropStep(video);
      const unit = Math.max(step.x, step.y) * (event.shiftKey ? 10 : 1) * (shape.width / cropSize(video, whole).width);
      change(cropFromStage(video, dragBox(box, grip, { x: arrow.x * unit, y: arrow.y * unit }, shape, 0)));
   };
   const keys = useEffectEvent((event: KeyboardEvent) => {
      if (blocked || event.defaultPrevented || document.querySelector("dialog[open]")) return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.closest("input, textarea, select")) return;
      if (event.key === "Escape") onCancel();
      else if (event.key === "Enter" && !(keyboardMode() && target?.closest("button"))) {
         event.preventDefault();
         onApply();
      }
   });
   useEffect(() => {
      const listener = (event: KeyboardEvent) => keys(event);
      window.addEventListener("keydown", listener);
      return () => window.removeEventListener("keydown", listener);
   }, []);
   const size = cropSize(video, draft);
   const full = cropSize(video, whole);
   const ratio = ratioLabel(box, shape);
   const place = {
      left: `${(box.x / shape.width) * 100}%`,
      top: `${(box.y / shape.height) * 100}%`,
      width: `${(box.width / shape.width) * 100}%`,
      height: `${(box.height / shape.height) * 100}%`,
   };
   const upright = { x: (box.x / shape.width) * full.width, y: (box.y / shape.height) * full.height };
   const edges = { n: upright.y, e: upright.x + size.width, s: upright.y + size.height, w: upright.x };
   return (
      <div
         className="crop-editor"
         role="group"
         aria-label="Crop video"
         onPointerDown={press}
         onPointerMove={move}
         onPointerUp={release}
         onLostPointerCapture={release}
         onClick={contain}
         onDoubleClick={contain}
         onContextMenu={(event) => {
            event.preventDefault();
            event.stopPropagation();
         }}
      >
         <div className="crop-stage">
            <div ref={picture} className="crop-picture" style={{ "--ratio": shape.width / shape.height } as CSSProperties}>
               <div className="crop-shade">
                  <i style={place} />
               </div>
               <div className={`crop-box${dragging ? " dragging" : ""}`} data-grip="move" style={place}>
                  {(Object.keys(sides) as (keyof typeof sides)[]).map((side) => (
                     <span
                        key={side}
                        data-grip={side}
                        role="slider"
                        tabIndex={0}
                        aria-label={`${sides[side]} edge`}
                        aria-orientation={side === "n" || side === "s" ? "vertical" : "horizontal"}
                        aria-valuemin={0}
                        aria-valuemax={side === "n" || side === "s" ? full.height : full.width}
                        aria-valuenow={Math.round(edges[side])}
                        onKeyDown={nudge(side)}
                     />
                  ))}
                  {corners.map((corner) => (
                     <span key={corner} data-grip={corner} />
                  ))}
               </div>
            </div>
         </div>
         <div className="crop-bar">
            <output>
               {size.width} × {size.height}
               {ratio && <span>{ratio}</span>}
            </output>
            <IconButton icon={faRotateLeft} label="Show everything" disabled={sameCrop(draft, whole)} onClick={() => change(whole)} />
            <Button icon={faXmark} onClick={onCancel}>
               Cancel
            </Button>
            <Button variant="primary" icon={faCheck} onClick={onApply}>
               Crop
            </Button>
         </div>
      </div>
   );
}
