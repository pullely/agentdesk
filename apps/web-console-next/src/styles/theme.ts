/**
 * The console's colour tokens (CR-2, design §1 of
 * specs/epics/agentdesk-console-redesign): a Cloudflare-style look — neutral
 * greys, blue actions, an orange brand mark — in light and dark.
 *
 * This module is the single source of the tokens. The root layout inlines
 * `themeCss()` into <head>, so the CSS variables exist before first paint, and
 * tests/web-console-next checks every text/ground pair from the same values.
 * Values are hex here and emitted as HSL triples, the form the Tailwind config
 * reads (`hsl(var(--primary))`, `hsl(var(--primary) / 0.1)`).
 */

export type TokenName =
  | "background"
  | "foreground"
  | "card"
  | "card-foreground"
  | "popover"
  | "popover-foreground"
  | "primary"
  | "primary-foreground"
  | "secondary"
  | "secondary-foreground"
  | "muted"
  | "muted-foreground"
  | "accent"
  | "accent-foreground"
  | "destructive"
  | "destructive-foreground"
  | "warning"
  | "warning-foreground"
  | "success"
  | "success-foreground"
  | "ask"
  | "ask-foreground"
  | "brand"
  | "brand-foreground"
  | "border"
  | "input"
  | "ring";

export type Palette = Record<TokenName, string>;

export const LIGHT: Palette = {
  background: "#f2f2f2",
  foreground: "#313131",
  card: "#ffffff",
  "card-foreground": "#313131",
  popover: "#ffffff",
  "popover-foreground": "#313131",
  primary: "#0051c3",
  "primary-foreground": "#ffffff",
  secondary: "#f7f7f7",
  "secondary-foreground": "#313131",
  muted: "#f7f7f7",
  "muted-foreground": "#595959",
  accent: "#ebebeb",
  "accent-foreground": "#313131",
  destructive: "#c0272d",
  "destructive-foreground": "#ffffff",
  warning: "#9a4d00",
  "warning-foreground": "#7a3d00",
  success: "#1e7e34",
  "success-foreground": "#ffffff",
  ask: "#6e44c8",
  "ask-foreground": "#ffffff",
  brand: "#f6821f",
  "brand-foreground": "#1d1d1d",
  border: "#d9d9d9",
  input: "#b3b3b3",
  ring: "#0051c3",
};

export const DARK: Palette = {
  background: "#1d1d1d",
  foreground: "#f2f2f2",
  card: "#262626",
  "card-foreground": "#f2f2f2",
  popover: "#262626",
  "popover-foreground": "#f2f2f2",
  primary: "#82b6ff",
  "primary-foreground": "#1d1d1d",
  secondary: "#2b2b2b",
  "secondary-foreground": "#f2f2f2",
  muted: "#2b2b2b",
  "muted-foreground": "#b3b3b3",
  accent: "#333333",
  "accent-foreground": "#f2f2f2",
  destructive: "#ff8a8a",
  "destructive-foreground": "#1d1d1d",
  warning: "#ffb35c",
  "warning-foreground": "#ffc785",
  success: "#5ed27f",
  "success-foreground": "#1d1d1d",
  ask: "#b9a0f7",
  "ask-foreground": "#1d1d1d",
  brand: "#f6821f",
  "brand-foreground": "#1d1d1d",
  border: "#3d3d3d",
  input: "#5c5c5c",
  ring: "#82b6ff",
};

/**
 * Text/ground pairs. `*-foreground` of a status colour is the text that sits on
 * that colour's tint (badges, notices), so warning-foreground is a darker
 * warning, not white: that is how the console has always used it. Each must
 * read at WCAG AA (4.5:1) in both themes.
 */
export const TEXT_PAIRS: [TokenName, TokenName][] = [
  ["foreground", "background"],
  ["foreground", "card"],
  ["muted-foreground", "background"],
  ["muted-foreground", "card"],
  ["muted-foreground", "muted"],
  ["primary", "card"],
  ["primary-foreground", "primary"],
  ["destructive", "card"],
  ["destructive-foreground", "destructive"],
  ["warning", "card"],
  ["warning-foreground", "card"],
  ["success", "card"],
  ["success-foreground", "success"],
  ["ask", "card"],
  ["ask-foreground", "ask"],
  ["brand-foreground", "brand"],
];

function rgb(hex: string): [number, number, number] {
  const n = hex.replace("#", "");
  return [0, 2, 4].map((i) => parseInt(n.slice(i, i + 2), 16)) as [number, number, number];
}

/** "#0051c3" → "215 100% 38%" (one decimal place, so the round trip stays exact enough). */
export function hexToHslTriple(hex: string): string {
  const [r, g, b] = rgb(hex).map((v) => v / 255) as [number, number, number];
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = (g - b) / d + (g < b ? 6 : 0);
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
  }
  const f = (x: number) => Math.round(x * 10) / 10;
  return `${f(h)} ${f(s * 100)}% ${f(l * 100)}%`;
}

function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  }) as [number, number, number];
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

/** WCAG 2 contrast ratio between two hex colours. */
export function contrast(a: string, b: string): number {
  const x = luminance(a);
  const y = luminance(b);
  return (Math.max(x, y) + 0.05) / (Math.min(x, y) + 0.05);
}

function block(selector: string, p: Palette): string {
  const vars = (Object.keys(p) as TokenName[]).map((k) => `--${k}:${hexToHslTriple(p[k])};`).join("");
  return `${selector}{${vars}}`;
}

/** The CSS the root layout inlines: light on :root, dark on `.dark` (next-themes' class). */
export function themeCss(): string {
  return `${block(":root", LIGHT)}${block(".dark", DARK)}:root{color-scheme:light}.dark{color-scheme:dark}`;
}
