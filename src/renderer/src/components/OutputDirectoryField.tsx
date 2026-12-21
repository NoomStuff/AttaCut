import { faFolderOpen } from "@fortawesome/free-solid-svg-icons";
import { Button } from "./Controls";

export function OutputDirectoryField({
   value,
   onChange,
   onError,
   disabled = false,
   id,
   label,
}: {
   value: string;
   onChange: (value: string) => void;
   onError: (error: unknown) => void;
   disabled?: boolean;
   id?: string;
   label?: string;
}) {
   return (
      <div className="directory-field">
         <input id={id} aria-label={label} value={value} disabled={disabled} onChange={(event) => onChange(event.target.value)} />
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
