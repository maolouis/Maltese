import { useRef, useState } from "react";
import { requestProactiveTry } from "./proactiveTry";
import type { Translations } from "./i18n/types";

export function ProactiveTryButton({ t }: { t: Translations }) {
  const [error, setError] = useState(false);
  const busy = useRef(false);
  return <div>
    <button type="button" onClick={() => {
      if (busy.current) return;
      busy.current = true;
      setError(false);
      void requestProactiveTry().catch(() => setError(true)).finally(() => { busy.current = false; });
    }}>{t.settings.proactiveChat.tryNow}</button>
    {error && <p role="alert">{t.settings.proactiveChat.tryFailed}</p>}
  </div>;
}
