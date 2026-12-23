import { useContext } from "react";
import type { CSSProperties } from "react";
import { CommandContext, bindingsFor, displayBindings } from "../editor/commands";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { faScissors, faFolderOpen, faFilm, faFileLines, faXmark } from "@fortawesome/free-solid-svg-icons";
import type { RecentEntry } from "../../../shared/recent";
import { formatTime } from "../../../shared/time";
import { clipColor } from "../editor/colors";
import { useRecentPreview } from "../lib/recentPreview";
import { Button } from "./Controls";

const HERO_HOLES = [15, 27, 39, 51, 63, 75, 87];
const HERO_HOLES_RIGHT = [104, 116, 128];

export function EmptyState({
   onImport,
   loading,
   mac,
   recent,
   onOpenRecent,
   onRemoveRecent,
}: {
   onImport: () => void;
   loading: boolean;
   mac: boolean;
   recent: RecentEntry[];
   onOpenRecent: (path: string) => void;
   onRemoveRecent: (path: string) => void;
}) {
   const context = useContext(CommandContext);
   const shortcut = context ? displayBindings(bindingsFor("open", context.overrides), mac) : "";
   return (
      <div className="empty-state">
         <div className="empty-hero" aria-hidden="true">
            <svg viewBox="0 0 148 76" width="148" height="76">
               <g>
                  <rect className="hero-body" x="8" y="22" width="90" height="36" rx="7" />
                  {HERO_HOLES.map((x) => (
                     <rect key={`lt${x}`} className="hero-hole" x={x} y="26.5" width="5" height="4.5" rx="1.5" />
                  ))}
                  {HERO_HOLES.map((x) => (
                     <rect key={`lb${x}`} className="hero-hole" x={x} y="49" width="5" height="4.5" rx="1.5" />
                  ))}
               </g>
               <g className="hero-piece">
                  <g className="hero-piece-inner">
                     <rect className="hero-body kept" x="98" y="22" width="42" height="36" rx="7" />
                     {HERO_HOLES_RIGHT.map((x) => (
                        <rect key={`rt${x}`} className="hero-hole" x={x} y="26.5" width="5" height="4.5" rx="1.5" />
                     ))}
                     {HERO_HOLES_RIGHT.map((x) => (
                        <rect key={`rb${x}`} className="hero-hole" x={x} y="49" width="5" height="4.5" rx="1.5" />
                     ))}
                  </g>
               </g>
               <line className="hero-cut" x1="98" y1="5" x2="98" y2="71" />
            </svg>
            <span className="hero-scissors">
               <FontAwesomeIcon icon={faScissors} />
            </span>
         </div>
         <h1>Cut your clips, move on.</h1>
         <p>Drop a video or AttaCut project here, or open one.</p>
         <Button command="open" shortcut="" icon={faFolderOpen} variant="primary" onClick={onImport} disabled={loading} tooltip={false}>
            Open file
         </Button>
         {shortcut && (
            <span className="empty-shortcut">
               or use <kbd className="keycap">{shortcut}</kbd>
            </span>
         )}
         {recent.length ? (
            <section className="recent-videos" aria-label="Recent videos">
               <h2>Recent</h2>
               <ul>
                  {recent.slice(0, 4).map((item) => (
                     <RecentCard
                        key={item.path}
                        item={item}
                        disabled={loading}
                        onOpen={() => onOpenRecent(item.path)}
                        onRemove={() => onRemoveRecent(item.path)}
                     />
                  ))}
               </ul>
            </section>
         ) : (
            <div className="empty-timeline" aria-hidden="true">
               <i className="empty-track" />
               <span className="empty-clip c0" />
               <span className="empty-clip c1" />
               <span className="empty-clip c2" />
               <span className="empty-playhead" />
            </div>
         )}
      </div>
   );
}
function RecentCard({ item, disabled, onOpen, onRemove }: { item: RecentEntry; disabled: boolean; onOpen: () => void; onRemove: () => void }) {
   const preview = useRecentPreview(item);
   const place = (seconds: number) => `${(100 * seconds) / item.duration}%`;
   return (
      <li>
         <button
            className="recent-card"
            disabled={disabled || item.missing}
            data-missing={item.missing || undefined}
            onClick={onOpen}
            title={item.missing ? `Not found: ${item.path}` : item.path}
         >
            <span className="recent-picture">
               {preview?.image ? <img src={preview.image} alt="" /> : <FontAwesomeIcon icon={item.kind === "project" ? faFileLines : faFilm} />}
               {item.kind === "project" && preview?.image && (
                  <span className="recent-kind">
                     <FontAwesomeIcon icon={faFileLines} />
                     Project
                  </span>
               )}
               {!item.missing && <time>{formatTime(item.duration, 0)}</time>}
            </span>
            <span className="recent-cuts" aria-hidden="true">
               {item.duration > 0 &&
                  preview?.clips.map((clip) => (
                     <i
                        key={clip.id}
                        style={{ left: place(clip.start), width: place(clip.end - clip.start), "--clip-color": clipColor(clip.color) } as CSSProperties}
                     />
                  ))}
            </span>
            <span className="recent-name">{item.name}</span>
            <span className="recent-folder">{item.missing ? "Not found" : item.directory.split(/[\\/]/).filter(Boolean).pop()}</span>
         </button>
         <button className="recent-remove" aria-label={`Remove ${item.name} from recent files`} title="Remove from recent files" onClick={onRemove}>
            <FontAwesomeIcon icon={faXmark} />
         </button>
      </li>
   );
}
