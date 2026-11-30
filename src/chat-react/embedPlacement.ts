/**
 * MUYU-582 layoutV4 (implementation-a/BOUNDARY-FROZEN.md §4): where an embed popover goes inside the host's safe area.
 * CSS px in inline-box coordinates (origin = the frozen inline iframe box). Pure, no DOM.
 * Order: below → above → side (right, then left; bottom- or top-aligned) → the larger of below/above with an inner
 * scroll → panel (inside the safe area, not anchored). One opening grows out of the inline box in at most one vertical
 * and one horizontal direction, and a re-placement while open keeps the directions it already grew in (`lock`).
 */
export type Box = { top: number; bottom: number; left: number; right: number };
export type Way = "below" | "above" | "side" | "below-scroll" | "above-scroll" | "panel";
export type Grow = { v?: "up" | "down"; h?: "left" | "right" };
export type Placement = { x: number; y: number; w: number; h: number; way: Way; grow: Grow };

export const GAP = 8;
/** One clickable row plus the list padding. */
export const MIN_H = 60;

const round = (n: number) => Math.round(n * 10) / 10;

/**
 * b: trigger rect; safe: host safe area; size: natural menu size; end: right-align to the trigger (model/preset menus)
 * instead of left-align (＋); inline: inline box size; lock: directions already grown in while this menu is open.
 * Returns null only when a locked re-placement has no room left on its side (the caller closes the menu).
 */
export function placePopover(b: Box, safe: Box, size: { w: number; h: number }, end: boolean, inline: { w: number; h: number }, lock: Grow = {}): Placement | null {
  const w = Math.min(size.w, safe.right - safe.left);
  const h = size.h;
  const grow = (x: number, y: number, hh: number): Grow => ({
    ...(y < 0 ? { v: "up" as const } : y + hh > inline.h ? { v: "down" as const } : {}),
    ...(x < 0 ? { h: "left" as const } : x + w > inline.w ? { h: "right" as const } : {}),
  });
  const fits = (g: Grow) => !(g.v && lock.v && g.v !== lock.v) && !(g.h && lock.h && g.h !== lock.h)
    // never both horizontal sides at once
    && !(g.h === "left" && w > inline.w);
  const candidates: Array<[number, number, number, Way]> = [];
  const anchored = Math.max(safe.left, Math.min(end ? b.right - w : b.left, safe.right - w));
  const below = safe.bottom - (b.bottom + GAP);
  const above = b.top - GAP - safe.top;
  if (below >= h) candidates.push([anchored, b.bottom + GAP, h, "below"]);
  if (above >= h) candidates.push([anchored, b.top - GAP - h, h, "above"]);
  for (const sx of [b.right + GAP, b.left - GAP - w]) {
    if (sx < safe.left || sx + w > safe.right) continue;
    if (b.bottom - h >= safe.top) candidates.push([sx, b.bottom - h, h, "side"]);
    if (b.top + h <= safe.bottom) candidates.push([sx, b.top, h, "side"]);
  }
  const scrolls: Array<[number, number, number, Way]> = [[anchored, b.bottom + GAP, below, "below-scroll"], [anchored, b.top - GAP - above, above, "above-scroll"]];
  if (above > below) scrolls.reverse();
  for (const s of scrolls) if (s[2] >= MIN_H) candidates.push(s);
  for (const [x, y, hh, way] of candidates) {
    const g = grow(x, y, hh);
    if (fits(g)) return { x: round(x), y: round(y), w: round(w), h: round(hh), way, grow: g };
  }
  // Panel: inside the safe area, grown out of one vertical side only (the one with more room, or the locked one).
  const up = lock.v ? lock.v === "up" : -safe.top >= safe.bottom - inline.h;
  if (lock.v && candidates.length) return null;
  const top = up ? safe.top : Math.max(safe.top, 0);
  const bottom = up ? Math.min(safe.bottom, inline.h) : safe.bottom;
  const hh = Math.max(1, Math.min(h, bottom - top));
  const g = grow(anchored, top, hh);
  return fits(g) ? { x: round(anchored), y: round(top), w: round(w), h: round(hh), way: "panel", grow: g } : null;
}
