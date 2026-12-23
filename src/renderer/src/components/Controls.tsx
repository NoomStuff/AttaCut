import { CommandContext, commandDefinitions, bindingsFor, displayBinding, displayBindings } from "../editor/commands";
import type { CommandId } from "../editor/commands";
import { useContext, useEffect, useId, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import type { ButtonHTMLAttributes, MouseEvent as ReactMouseEvent, ReactNode, Ref } from "react";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import type { IconDefinition } from "@fortawesome/fontawesome-svg-core";
import { faXmark } from "@fortawesome/free-solid-svg-icons";

export function TooltipHost({ children }: { children: ReactNode }) {
   const ref = useRef<HTMLSpanElement>(null);
   const [hovered, setHovered] = useState(false);
   const [focused, setFocused] = useState(false);
   const active = hovered || focused;
   useLayoutEffect(() => {
      if (!active) return;
      const host = ref.current!;
      const tooltip = host.querySelector<HTMLElement>(".tooltip")!;
      const position = () => {
         tooltip.style.removeProperty("--tooltip-shift");
         const rect = tooltip.getBoundingClientRect();
         const margin = 8;
         const left = Math.max(margin, Math.min(rect.left, document.documentElement.clientWidth - rect.width - margin));
         tooltip.style.setProperty("--tooltip-shift", `${left - rect.left}px`);
      };
      position();
      const observer = new ResizeObserver(position);
      observer.observe(host);
      observer.observe(tooltip);
      window.addEventListener("resize", position);
      window.addEventListener("scroll", position, true);
      return () => {
         observer.disconnect();
         window.removeEventListener("resize", position);
         window.removeEventListener("scroll", position, true);
      };
   }, [active]);
   return (
      <span
         ref={ref}
         className="tooltip-host"
         onMouseEnter={() => setHovered(true)}
         onMouseLeave={() => setHovered(false)}
         onFocus={() => setFocused(true)}
         onBlur={() => setFocused(false)}
      >
         {children}
      </span>
   );
}

/** Every binding that fits on one line. A binding that would wrap is hidden instead. */
export function BindingKeys({ bindings, mac }: { bindings: readonly string[]; mac: boolean }) {
   if (!bindings.length) return null;
   return (
      <kbd className="binding-keys">
         {bindings.map((binding) => (
            <span key={binding}>{displayBinding(binding, mac)}</span>
         ))}
      </kbd>
   );
}
interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
   command?: CommandId | undefined;
   icon?: IconDefinition;
   shortcut?: string;
   active?: boolean;
   /** `danger` does the damage. `danger-quiet` leads to a confirmation. */
   variant?: "primary" | "secondary" | "quiet" | "danger" | "danger-quiet";
   /** Buttons whose label already says everything the tooltip would. */
   tooltip?: boolean;
}
export function Button({ command, icon, shortcut, active, variant = "quiet", tooltip = true, children, className = "", ...props }: ButtonProps) {
   const context = useContext(CommandContext);
   const tooltipId = useId();
   const action = command && context ? context.commands[command] : null;
   const disabled = useRef<boolean>(undefined);
   const available = action?.enabled();
   if (!context?.held || available || disabled.current === undefined) disabled.current = available === undefined ? undefined : !available;
   if (command && context) shortcut ??= displayBindings(bindingsFor(command, context.overrides).slice(0, 1), context.mac);
   // A single-key shortcut found in the label is underlined there instead of shown as a key cap.
   const found = shortcut?.length === 1 && typeof children === "string" ? children.toUpperCase().indexOf(shortcut.toUpperCase()) : -1;
   const mnemonic = found >= 0 ? found : undefined;
   const button = (
      <button
         aria-label={typeof children === "string" ? children : undefined}
         aria-describedby={command && tooltip && children !== undefined ? tooltipId : undefined}
         data-command={command}
         disabled={disabled.current}
         onClick={action?.run}
         {...props}
         className={`button ${variant} ${active ? "active" : ""} ${className}`}
      >
         {icon && <FontAwesomeIcon icon={icon} />}
         <span>{mnemonic === undefined ? children : <MnemonicLabel label={children as string} at={mnemonic} />}</span>
         {shortcut && mnemonic === undefined && <kbd>{shortcut}</kbd>}
      </button>
   );
   if (!command || !context || children === undefined || !tooltip) return button;
   const binding = displayBindings(bindingsFor(command, context.overrides), context.mac);
   return (
      <TooltipHost>
         {button}
         <span role="tooltip" id={tooltipId} className="bubble tooltip">
            {commandDefinitions[command].label}
            {binding && <kbd>{binding}</kbd>}
         </span>
      </TooltipHost>
   );
}
function MnemonicLabel({ label, at }: { label: string; at: number }) {
   return (
      <>
         {label.slice(0, at)}
         <u className="mnemonic">{label[at]}</u>
         {label.slice(at + 1)}
      </>
   );
}
interface IconButtonProps extends Omit<ButtonProps, "icon"> {
   icon: IconDefinition;
   label: string;
   /** Shows a command's shortcut in the tooltip without wiring the click to it. */
   shortcutFrom?: CommandId;
}
export function IconButton({ command, shortcutFrom, icon, label, shortcut, className = "", ...props }: IconButtonProps) {
   const context = useContext(CommandContext);
   const lookup = command ?? shortcutFrom;
   if (lookup && context) shortcut ??= displayBindings(bindingsFor(lookup, context.overrides), context.mac);
   const id = useId();
   return (
      <TooltipHost>
         <Button command={command} shortcut="" {...props} aria-label={label} aria-describedby={id} icon={icon} className={`icon-button ${className}`} />
         <span role="tooltip" id={id} className="bubble tooltip">
            {label}
            {shortcut && <kbd>{shortcut}</kbd>}
         </span>
      </TooltipHost>
   );
}
export function Modal({
   title,
   description,
   tabs,
   onClose,
   onEnter,
   children,
   className = "",
   closeDisabled = false,
   close,
}: {
   title: string;
   description?: string;
   /** Switches the whole panel, so it sits beside the title. */
   tabs?: ReactNode;
   onClose: () => void;
   /** Enter pressed while no control in the dialog has focus. */
   onEnter?: () => void;
   children: ReactNode;
   className?: string;
   closeDisabled?: boolean;
   /** Receives a function that closes the dialog like its own button does. `onClose` runs once it has faded. */
   close?: Ref<() => void>;
}) {
   const ref = useRef<HTMLDialogElement>(null);
   const titleId = useId();
   const [closing, setClosing] = useState(false);
   const timer = useRef(0);
   useEffect(() => {
      const dialog = ref.current!;
      dialog.showModal();
      dialog.focus();
      return () => {
         window.clearTimeout(timer.current);
         dialog.close();
      };
   }, []);
   // The dialog closes natively at once: its fading backdrop would swallow clicks meant for the app behind it.
   const requestClose = () => {
      if (closing || closeDisabled) return;
      setClosing(true);
      ref.current?.close();
      timer.current = window.setTimeout(onClose, 140);
   };
   useImperativeHandle(close, () => requestClose);
   // A drag that starts inside and ends on the backdrop fires a click there, so only presses that began outside may close.
   const downOutside = useRef(false);
   const outside = (event: ReactMouseEvent<HTMLDialogElement>) => {
      const rect = event.currentTarget.getBoundingClientRect();
      return event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom;
   };
   return (
      <dialog
         ref={ref}
         className={`modal ${className}${closing ? " closing" : ""}`}
         tabIndex={-1}
         aria-labelledby={titleId}
         onCancel={(event) => {
            event.preventDefault();
            requestClose();
         }}
         onKeyDown={(event) => {
            if (event.key === "Enter" && !event.repeat && !closing && event.target === event.currentTarget) onEnter?.();
         }}
         onPointerDown={(event) => {
            downOutside.current = event.target === event.currentTarget && outside(event);
         }}
         onClick={(event) => {
            if (downOutside.current && event.target === event.currentTarget && outside(event)) requestClose();
         }}
      >
         <div className="modal-header">
            <div>
               <h2 id={titleId}>{title}</h2>
               {description && <p>{description}</p>}
            </div>
            {tabs}
            <IconButton icon={faXmark} label="Close panel" disabled={closeDisabled} onClick={requestClose} />
         </div>
         {children}
      </dialog>
   );
}
/** Thumb travel in px, and how much a pressed thumb widens. Keep in sync with Controls.css. */
const switchTravel = 16;
const thumbStretch = 4;
/** A drag past either end moves the thumb this much slower, up to the limit. */
const overshootRate = 0.25;
const overshootLimit = 3;

export function Toggle({
   label,
   checked,
   onChange,
   description,
   disabled,
   icon,
}: {
   label: string;
   checked: boolean;
   onChange: (checked: boolean) => void;
   description?: string;
   disabled?: boolean;
   icon?: IconDefinition;
}) {
   const descriptionId = useId();
   const row = useRef<HTMLLabelElement>(null);
   const drag = useRef<{ pointer: number; startX: number; from: number; position: number; moved: boolean } | null>(null);
   // The click that follows a drag release would flip the switch a second time.
   const swallowClick = useRef(false);
   const travel = switchTravel - thumbStretch;
   const place = (position: number) => {
      const element = row.current;
      if (!element) return;
      const progress = Math.min(1, Math.max(0, position / travel));
      element.dataset["dragging"] = "";
      element.dataset["intent"] = progress > 0.5 ? "on" : "off";
      element.style.setProperty("--thumb-x", `${position}px`);
      element.style.setProperty("--switch-progress", `${Math.round(progress * 100)}%`);
   };
   const release = () => {
      const element = row.current;
      if (element) {
         delete element.dataset["dragging"];
         delete element.dataset["intent"];
         delete element.dataset["pressed"];
         element.style.removeProperty("--thumb-x");
         element.style.removeProperty("--switch-progress");
      }
      drag.current = null;
   };
   return (
      <label className="toggle-row" ref={row}>
         {icon && <FontAwesomeIcon className="row-icon" icon={icon} />}
         <span>
            {label}
            {description && <small id={descriptionId}>{description}</small>}
         </span>
         <input
            type="checkbox"
            role="switch"
            aria-label={label}
            aria-describedby={description ? descriptionId : undefined}
            checked={checked}
            disabled={disabled}
            // React fires onChange for the click that ends a drag, so that click is ignored.
            onChange={(event) => {
               if (!swallowClick.current) onChange(event.target.checked);
            }}
            onPointerDown={(event) => {
               if (disabled || event.button !== 0) return;
               swallowClick.current = false;
               event.currentTarget.setPointerCapture(event.pointerId);
               if (row.current) row.current.dataset["pressed"] = "";
               const from = checked ? travel : 0;
               drag.current = { pointer: event.pointerId, startX: event.clientX, from, position: from, moved: false };
            }}
            onPointerMove={(event) => {
               const current = drag.current;
               if (!current || current.pointer !== event.pointerId) return;
               const offset = event.clientX - current.startX;
               if (!current.moved && Math.abs(offset) < 3) return;
               current.moved = true;
               const raw = current.from + offset;
               const past = raw < 0 ? raw : raw > travel ? raw - travel : 0;
               const overshoot = Math.sign(past) * Math.min(overshootLimit, Math.abs(past) * overshootRate);
               current.position = Math.min(travel, Math.max(0, raw)) + overshoot;
               place(current.position);
            }}
            onPointerUp={(event) => {
               const current = drag.current;
               if (!current || current.pointer !== event.pointerId) return;
               release();
               if (!current.moved) return;
               swallowClick.current = true;
               // Deferred so the click after the drag is ignored first.
               const next = current.position > travel / 2;
               window.setTimeout(() => {
                  swallowClick.current = false;
                  if (next !== checked) onChange(next);
               });
            }}
            onPointerCancel={release}
         />
         <span className="switch" aria-hidden="true" />
      </label>
   );
}
