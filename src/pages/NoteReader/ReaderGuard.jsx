import { useEffect, useMemo, useRef } from "react";

/* =========================================================
   Reader guard
   ---------------------------------------------------------
   Content protection for the reader. Only copying text is
   meant to be possible; there is no print / PDF / share.

   IMPORTANT: a web page can NOT truly stop an operating-system
   screenshot or screen recording. What this does is make leaks
   harder and traceable:
     - printing / "Save as PDF" produces a blank page
     - Ctrl/Cmd + P and Ctrl/Cmd + S are blocked
     - the note is blurred when the window/tab loses focus,
       when the app goes to the background, and on PrintScreen
     - a faint watermark is drawn over the content
     - images cannot be dragged out or saved from the menu
   For a real screenshot block, wrap the app natively (Android
   FLAG_SECURE, e.g. Capacitor privacy-screen / expo-screen-capture).
========================================================= */

const GUARD_STYLE_ID = "rg-guard-style";

const GUARD_IFRAME_CSS = `
@media print{html,body{display:none!important}}
img,svg image{-webkit-user-drag:none;user-drag:none}
`;

function isBlockedShortcut(e) {
  if (!(e.ctrlKey || e.metaKey)) return false;
  const key = (e.key || "").toLowerCase();
  return key === "p" || key === "s";
}

/* ---------------------------------------------------------
   Window-level guard (the reader page itself)
--------------------------------------------------------- */

export function useWindowGuard({ shieldEnabled, onShield, onBlocked }) {
  const handlersRef = useRef({});
  handlersRef.current = { shieldEnabled, onShield, onBlocked };
  const recheckRef = useRef(() => {});

  /* html.rg-secure turns on the blank @media print rule. */
  useEffect(() => {
    document.documentElement.classList.add("rg-secure");
    return () => document.documentElement.classList.remove("rg-secure");
  }, []);

  /* Shield: blur the note while it is not the active window. */
  useEffect(() => {
    const coarse =
      typeof window.matchMedia === "function" && window.matchMedia("(pointer: coarse)").matches;

    const check = () => {
      const { shieldEnabled: enabled, onShield: setShield } = handlersRef.current;
      if (!enabled) {
        setShield(false);
        return;
      }
      const hidden = document.visibilityState === "hidden";
      /* On phones taps inside the note can move focus around, so the
         shield there only reacts to the app/tab being hidden. */
      const unfocused = !coarse && !document.hasFocus();
      setShield(hidden || unfocused);
    };
    recheckRef.current = check;

    const onBlur = () => window.setTimeout(check, 80);
    document.addEventListener("visibilitychange", check);
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", check);
    window.addEventListener("pageshow", check);
    check();
    return () => {
      document.removeEventListener("visibilitychange", check);
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", check);
      window.removeEventListener("pageshow", check);
    };
  }, [shieldEnabled]);

  const api = useMemo(() => {
    const blocked = () =>
      handlersRef.current.onBlocked?.("Printing and saving are disabled for security");

    const onPrintScreen = () => {
      const { shieldEnabled: enabled, onShield: setShield } = handlersRef.current;
      if (!enabled) return;
      setShield(true);
      try {
        navigator.clipboard?.writeText("").catch(() => {});
      } catch {
        /* best effort */
      }
      window.setTimeout(() => recheckRef.current(), 1800);
    };

    const onKeyDown = (e) => {
      if (isBlockedShortcut(e)) {
        e.preventDefault();
        e.stopPropagation();
        blocked();
      } else if (e.key === "PrintScreen") {
        onPrintScreen();
      }
    };
    const onKeyUp = (e) => {
      if (e.key === "PrintScreen") onPrintScreen();
    };

    return { blocked, onKeyDown, onKeyUp, onPrintScreen };
  }, []);

  /* Keyboard + beforeprint on the reader page. */
  useEffect(() => {
    window.addEventListener("keydown", api.onKeyDown, true);
    window.addEventListener("keyup", api.onKeyUp, true);
    window.addEventListener("beforeprint", api.blocked);
    return () => {
      window.removeEventListener("keydown", api.onKeyDown, true);
      window.removeEventListener("keyup", api.onKeyUp, true);
      window.removeEventListener("beforeprint", api.blocked);
    };
  }, [api]);

  /* Same protection inside the note iframe. Returns a cleanup. */
  const attach = useMemo(
    () => (doc) => {
      if (!doc || !doc.documentElement) return () => {};
      const win = doc.defaultView;
      if (!doc.getElementById(GUARD_STYLE_ID)) {
        const style = doc.createElement("style");
        style.id = GUARD_STYLE_ID;
        style.textContent = GUARD_IFRAME_CSS;
        (doc.head || doc.documentElement).appendChild(style);
      }
      const onContextMenu = (e) => {
        if (e.target?.closest?.("img, svg, canvas")) e.preventDefault();
      };
      const onDragStart = (e) => {
        if (e.target?.closest?.("img, svg, canvas")) e.preventDefault();
      };
      doc.addEventListener("keydown", api.onKeyDown, true);
      doc.addEventListener("keyup", api.onKeyUp, true);
      doc.addEventListener("contextmenu", onContextMenu);
      doc.addEventListener("dragstart", onDragStart);
      win?.addEventListener("beforeprint", api.blocked);
      return () => {
        doc.removeEventListener("keydown", api.onKeyDown, true);
        doc.removeEventListener("keyup", api.onKeyUp, true);
        doc.removeEventListener("contextmenu", onContextMenu);
        doc.removeEventListener("dragstart", onDragStart);
        win?.removeEventListener("beforeprint", api.blocked);
      };
    },
    [api]
  );

  return { attach };
}

/* ---------------------------------------------------------
   Shield cover (shown while the note is hidden)
--------------------------------------------------------- */

export function ShieldCover({ show }) {
  if (!show) return null;
  return (
    <div className="rg-shield" role="alert">
      <span className="rg-shield-icon" aria-hidden="true">
        🔒
      </span>
      <strong>Note hidden</strong>
      <span>Come back to this window to keep reading.</span>
    </div>
  );
}

/* ---------------------------------------------------------
   Watermark (tiled text, follows the theme colour)
--------------------------------------------------------- */

function buildWatermarkUrl(text) {
  const safe = text.replace(/&/g, "&amp;").replace(/</g, "&lt;");
  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="260" height="190">` +
    `<text x="130" y="95" text-anchor="middle" transform="rotate(-24 130 95)" ` +
    `font-family="Arial,Helvetica,sans-serif" font-size="17" font-weight="700" ` +
    `fill="#000">${safe}</text></svg>`;
  return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
}

export function Watermark({ show, text }) {
  const url = useMemo(() => buildWatermarkUrl(text), [text]);
  if (!show) return null;
  return (
    <div
      className="rg-watermark"
      aria-hidden="true"
      style={{ WebkitMaskImage: url, maskImage: url }}
    />
  );
}