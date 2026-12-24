import { faClockRotateLeft, faFolderOpen } from "@fortawesome/free-solid-svg-icons";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { Button } from "./Controls";
import { DropdownSelect } from "./DropdownSelect";

export function OutputDirectoryField({
   value,
   onChange,
   onError,
   disabled = false,
   id,
   label,
   sourceDirectory,
   recent,
}: {
   value: string;
   onChange: (value: string) => void;
   onError: (error: unknown) => void;
   disabled?: boolean;
   id?: string;
   label?: string;
   /** The folder the open video is in. */
   sourceDirectory: string;
   /** Folders exported to before, newest first. */
   recent: readonly string[];
}) {
   const others = recent.filter((path) => path !== sourceDirectory);
   return (
      <div className="directory-field">
         <div className="directory-path">
            <input id={id} aria-label={label} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)} />
            {(others.length > 0 || value !== sourceDirectory) && (
               <DropdownSelect
                  className="directory-recent"
                  label="Recent folders"
                  options={[{ value: sourceDirectory, label: "Same folder as the video" }, ...others.map((path) => ({ value: path, label: path }))]}
                  value={[value]}
                  required
                  disabled={disabled}
                  onChange={([path]) => path && onChange(path)}
                  trigger={<FontAwesomeIcon icon={faClockRotateLeft} />}
               />
            )}
         </div>
         <Button
            variant="secondary"
            icon={faFolderOpen}
            disabled={disabled}
            onClick={() => {
               void window.desktop
                  .chooseDirectory(value)
                  .then((path) => {
                     if (path) onChange(path);
                  })
                  .catch(onError);
            }}
         >
            Browse
         </Button>
      </div>
   );
}
