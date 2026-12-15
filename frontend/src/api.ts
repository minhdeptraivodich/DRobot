export interface Reading {
  id: number;
  deviceId: string;
  temperature: number;
  humidity: number;
  timestamp: string;
  receivedAt: string;
  source: 'device' | 'simulator';
}

export interface Device {
  deviceId: string;
  lastSeen: string;
  online: boolean;
  source: 'device' | 'simulator';
  temperature: number;
  humidity: number;
}

export interface SeriesPoint {
  timestamp: string;
  temperature: number;
  humidity: number;
  samples: number;
}

export interface HistoryResponse {
  data: Reading[];
  pagination: { page: number; limit: number; total: number; pages: number };
}

export const API_URL = (import.meta.env.VITE_API_URL ?? '').replace(/\/$/, '');

export class ApiError extends Error {
  constructor(public status: number, message: string) { super(message); this.name = 'ApiError'; }
}

async function parseResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null;
    throw new ApiError(response.status, body?.error || `Yêu cầu thất bại (${response.status})`);
  }
  return response.json() as Promise<T>;
}

export async function postJson<T>(path: string, body?: unknown): Promise<T> {
  const response = await fetch(`${API_URL}${path}`, {
    method: 'POST', credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  return parseResponse<T>(response);
}

export async function getJson<T>(path: string): Promise<T> {
  const response = await fetch(`${API_URL}${path}`, { credentials: 'include', cache: 'no-store' });
  return parseResponse<T>(response);
}

export function queryString(params: Record<string, string | number | undefined>) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') query.set(key, String(value));
  }
  return query.toString();
}
