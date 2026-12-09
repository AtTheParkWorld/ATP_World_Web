/**
 * Personal Records (PR) log — manual-entry bests per activity.
 * Mirrors backend/src/routes/prs.js.
 */
import { api } from './client';

export type PrUnit = 'time' | 'reps';

export interface PrType {
  slug: string;
  name: string;
  distance: string | null;
  unit: PrUnit;
  icon: string;
}

export interface PrEntry {
  id: string;
  pr_type: string;
  value_seconds: number | null;
  value_reps: number | null;
  source: 'manual' | 'wearable' | string;
  notes: string | null;
  recorded_at: string;
  created_at: string;
}

export interface PrPayload {
  entries: PrEntry[];
  best: Record<string, PrEntry>;
  types: PrType[];
}

export function listTypes(): Promise<{ types: PrType[] }> {
  return api.get('/prs/types');
}

export function listMemberPrs(memberId: string): Promise<PrPayload> {
  return api.get(`/prs/members/${encodeURIComponent(memberId)}`);
}

export interface AddPrInput {
  pr_type: string;
  value_seconds?: number;
  value_reps?: number;
  recorded_at?: string;
  notes?: string;
}

export function addPr(input: AddPrInput): Promise<{ entry: PrEntry }> {
  return api.post('/prs/me', input);
}

export function deletePr(id: string): Promise<{ success: true }> {
  return api.delete(`/prs/me/${encodeURIComponent(id)}`);
}

export function formatTime(secs: number | null | undefined): string {
  if (secs == null || !Number.isFinite(+secs)) return '—';
  const s = Math.round(+secs);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${m}:${pad(r)}`;
}

/** Accepts "mm:ss" or "h:mm:ss". Returns seconds, or null if unparseable. */
export function parseTime(str: string): number | null {
  const parts = str.trim().split(':').map((p) => p.trim());
  if (!parts.every((p) => /^\d+$/.test(p))) return null;
  const n = parts.map(Number);
  if (n.length === 2) return n[0]! * 60 + n[1]!;
  if (n.length === 3) return n[0]! * 3600 + n[1]! * 60 + n[2]!;
  return null;
}
