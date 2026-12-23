import { useState } from "react";
import { faHeart, faScissors } from "@fortawesome/free-solid-svg-icons";
import { FontAwesomeIcon } from "@fortawesome/react-fontawesome";
import { Button, Modal } from "./Controls";
import { errorText } from "../lib/errors";

const repositoryUrl = "https://github.com/NoomStuff/AttaCut";
const licenseUrl = `${repositoryUrl}/blob/main/LICENSE`;
const websiteUrl = "https://noomstuff.com";

export function AboutPanel({ version, onClose }: { version: string; onClose: () => void }) {
   const [error, setError] = useState("");
   const attempt = (action: Promise<void>) => {
      setError("");
      void action.catch((value: unknown) => setError(errorText(value)));
   };
   const open = (url: string) => attempt(window.desktop.openExternal(url));
   return (
      <Modal title="About" onClose={onClose} className="modal-small">
         <div className="modal-body">
            <div className="about-head">
               <div className="about-mark" aria-hidden="true">
                  <FontAwesomeIcon icon={faScissors} />
               </div>
               <div>
                  <h3>AttaCut</h3>
                  <small>Version {version}</small>
               </div>
            </div>
            <p className="muted">Cut your clips, move on.</p>
            <p>A trimmer for getting clips out of a recording with as little effort as possible. Mark the ranges you want to keep, then export them.</p>
            <p>The name comes from Atta, a genus of leafcutter ants, famous for cutting leaves into pieces with remarkable precision.</p>
            <div className="about-links">
               <Button variant="secondary" onClick={() => open(repositoryUrl)}>
                  GitHub
               </Button>
               <Button variant="secondary" onClick={() => open(licenseUrl)}>
                  MIT License
               </Button>
               <Button variant="secondary" onClick={() => attempt(window.desktop.openNotices())}>
                  Third-party notices
               </Button>
            </div>
            {error && (
               <div className="inline-error" role="alert">
                  {error}
               </div>
            )}
         </div>
         <div className="modal-footer about-footer">
            Vibe-coded with <FontAwesomeIcon icon={faHeart} className="about-heart" /> by{" "}
            <button className="link" onClick={() => open(websiteUrl)}>
               NoomStuff
            </button>
         </div>
      </Modal>
   );
}
