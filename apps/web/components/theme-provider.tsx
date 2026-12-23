"use client";

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode,
} from "react";
import { desktopShell, macShell, mobileShell } from "@/lib/shell";
import {
  DARK_QUERY,
  THEME_STORAGE_KEY,
  applyTheme,
  followsDevice,
  readStoredTheme,
  resolveTheme,
  themeOf,
  type ResolvedTheme,
  type Theme,
} from "@/lib/theme/theme";

function syncShell(resolved: ResolvedTheme, system: boolean) {
  const desktop = desktopShell();
  const mac = macShell();
  const mobile = mobileShell();
  if (!desktop?.setTheme && !mac && !mobile?.setTheme) return;
  // The CSS optimizer may shorten #000000 to #000; native color parsers need six digits.
  const background = getComputedStyle(document.documentElement).getPropertyValue("--background").trim()
    .replace(/^#([\da-f])([\da-f])([\da-f])$/i, "#$1$1$2$2$3$3");
  if (typeof desktop?.setTheme === "function") {
    void desktop.setTheme(background, resolved === "dark", system);
    return;
  }
  if (mac) {
    mac.setTheme(background, resolved === "dark", system);
    return;
  }
  if (typeof mobile?.setTheme !== "function") return;
  // Android's bridge matches a call by its argument count, so only the iPhone hears whether this follows the system.
  if (mobile.platform() === "ios") mobile.setTheme(background, resolved === "dark", system);
  else mobile.setTheme(background, resolved === "dark");
}

function apply(theme: Theme) {
  const resolved = resolveTheme(theme);
  applyTheme(resolved, theme);
  syncShell(resolved, followsDevice(theme));
}

type ThemeContextValue = {
  theme: Theme;
  setTheme: (theme: Theme) => void;
};

const ThemeContext = createContext<ThemeContextValue | null>(null);

export function ThemeProvider({ children }: { children: ReactNode }) {
  const [theme, setThemeState] = useState<Theme>(() =>
    typeof window === "undefined" ? "system" : readStoredTheme(),
  );

  useLayoutEffect(() => {
    apply(theme);
  }, [theme]);

  useEffect(() => {
    const media = window.matchMedia(DARK_QUERY);
    const onMedia = () => {
      if (followsDevice(theme)) apply(theme);
    };
    const onStorage = (event: StorageEvent) => {
      if (event.key !== THEME_STORAGE_KEY) return;
      setThemeState(themeOf(event.newValue));
    };
    media.addEventListener("change", onMedia);
    window.addEventListener("storage", onStorage);
    return () => {
      media.removeEventListener("change", onMedia);
      window.removeEventListener("storage", onStorage);
    };
  }, [theme]);

  const setTheme = useCallback((next: Theme) => {
    setThemeState(next);
    apply(next);
    try {
      window.localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      /* private mode or storage disabled: the choice lasts for this page */
    }
  }, []);

  const value = useMemo(() => ({ theme, setTheme }), [theme, setTheme]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const context = useContext(ThemeContext);
  if (!context) throw new Error("useTheme must be used within ThemeProvider");
  return context;
}
