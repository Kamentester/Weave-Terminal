// Native Weave resolves indexed colours in libghostty, including existing text.
// Other terminal hosts receive the same neutral roles as explicit RGB values.
const indexed = process.env.WEAVE_NATIVE_PALETTE === "1";
function role(index:number, fallback:string, background=false) {
  if(indexed) return "\x1b[" + (background ? 48 : 38) + ";5;" + index + "m";
  return background ? c.bg(fallback) : c.fg(fallback);
}

export const c = {
  // Base palette
  fg: (hex: string) => `\x1b[38;2;${hexToRgb(hex)}m`,
  bg: (hex: string) => `\x1b[48;2;${hexToRgb(hex)}m`,

  accent:   () => role(15,"#f2f2f2"),
  text:     () => role(7,"#d9d9d9"),
  white:    () => role(6,"#c4c4c4"),
  grey:     () => role(5,"#acacac"),
  dim:      () => role(8,"#909090"),
  dark:     () => role(4,"#303030"),
  green:    () => role(2,"#cecece"),
  red:      () => role(1,"#f2f2f2"),
  bgBlack:  () => role(0,"#101010",true),
  bgDark:   () => role(3,"#1c1c1c",true),
  bgGrey:   () => role(4,"#303030",true),

  // Styles
  bold:     () => "\x1b[1m",
  dim2:     () => "\x1b[2m",
  italic:   () => "\x1b[3m",
  reset:    () => "\x1b[0m",
  clearLine:() => "\x1b[2K",
  cursorUp: (n = 1) => `\x1b[${n}A`,
  cursorDown:(n = 1) => `\x1b[${n}B`,
  cursorStart: () => "\r",
} as const;

function hexToRgb(hex: string): string {
  const h = hex.replace("#", "");
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return `${r};${g};${b}`;
}

// ── Composite style helpers ──────────────────────────────────────────────────

/**
 * Wrap `s` in a foreground colour, re-applying that colour after every inner
 * reset (`\x1b[0m`) so nested style helpers don't leak. Without this, an inner
 * `style.accent(model)` inside `style.muted(...)` emits a hard reset that kills
 * the outer grey — text after the model name then renders in the terminal
 * default colour instead of muted grey. nestSafe re-opens the outer colour
 * after each inner reset, keeping the wrapper's style intact across nested
 * segments. The final `\x1b[0m` closes everything.
 */
function nestSafe(open: string, s: string): string {
  const reopen = `${c.reset()}${open}`;
  return `${open}${s.replace(/\x1b\[0m/g, reopen)}${c.reset()}`;
}

export const style = {
  /** "weave" logo text */
  logo:       (s: string) => `${c.bold()}${c.accent()}${s}${c.reset()}`,
  /** Muted label (e.g. provider/model) — nest-safe */
  label:      (s: string) => nestSafe(c.dim(), s),
  /** Primary text (light grey) — nest-safe */
  text:       (s: string) => nestSafe(c.text(), s),
  /** Dim/secondary text — nest-safe */
  muted:      (s: string) => nestSafe(c.grey(), s),
  /** Very dim text — nest-safe */
  faint:      (s: string) => nestSafe(c.dim(), s),
  /** Accent highlight — nest-safe */
  accent:     (s: string) => nestSafe(c.accent(), s),
  /** Success status */
  ok:         (s: string) => `${c.green()}${s}${c.reset()}`,
  /** Error status */
  err:        (s: string) => `${c.bold()}${c.red()}${s}${c.reset()}`,
  /** Tool name in a call line */
  tool:       (s: string) => `${c.bold()}${c.accent()}${s}${c.reset()}`,
  /** File path */
  path:       (s: string) => `${c.italic()}${c.white()}${s}${c.reset()}`,
  /** Separator line (grey) */
  separator:  () => `${c.dim()}${"─".repeat(60)}${c.reset()}`,
  /** Divider with text */
  divider:    (label: string) => {
    const pad = 60 - label.length - 4;
    const left = "─".repeat(Math.max(2, Math.floor(pad / 2)));
    const right = "─".repeat(Math.max(2, Math.ceil(pad / 2)));
    return `${c.dim()}${left} ${label} ${right}${c.reset()}`;
  },
} as const;
