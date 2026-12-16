export type BannerKind = "scheduled" | "updated" | "delivered" | "refined" | "rolled-back" | "paused" | "failed";
export interface BannerEvent { kind: BannerKind; title: string; detail: string; priority: number; at: string; }
export function sortBanners(events: readonly BannerEvent[]): BannerEvent[] { return [...events].sort((a, b) => b.priority - a.priority || a.at.localeCompare(b.at) || a.kind.localeCompare(b.kind) || a.title.localeCompare(b.title)); }
export function formatBanner(event: BannerEvent): string { return `${event.kind.toUpperCase().padEnd(10)} ${event.title} — ${event.detail}`; }
export function transitionBanner(kind: BannerKind, title: string, detail: string, at = new Date().toISOString(), priority = 2): BannerEvent { return { kind, title, detail, at, priority }; }
