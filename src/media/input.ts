import { BadRequestException } from '@nestjs/common';

export function invalid(message: string): never {
  throw new BadRequestException(message);
}

export function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid('Expected a JSON object');
  return value as Record<string, unknown>;
}

export function text(value: unknown, name: string, max: number, allowEmpty = false): string {
  if (typeof value !== 'string' || value.length > max || (!allowEmpty && !value.trim()) || value.includes('\0')) {
    invalid(`${name} must be a string of at most ${max} characters`);
  }
  return value.trim();
}

export function integer(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < min || value > max) {
    invalid(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

export function list<T>(value: unknown, name: string, max: number, parse: (entry: unknown) => T): T[] {
  if (!Array.isArray(value) || value.length > max) invalid(`${name} must be an array of at most ${max} items`);
  return value.map(parse);
}

export function uuid(value: unknown, name = 'id'): string {
  const id = text(value, name, 36).toLowerCase();
  if (!/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/.test(id)) invalid(`Invalid ${name}`);
  return id;
}

export function slug(value: unknown): string {
  const id = text(value, 'slug', 120);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) invalid('Invalid slug');
  return id;
}

export function playableId(value: unknown): string {
  const id = text(value, 'playable id', 80);
  if (!/^[\w-]+$/.test(id)) invalid('Invalid playable id');
  return id;
}

export function artwork(value: unknown): string {
  const url = text(value, 'artwork', 1000);
  if (/^\/(?!\/)[\w/.-]+$/.test(url)) return url;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) return parsed.href;
  } catch { /* Report the same validation error for malformed URLs. */ }
  return invalid('Artwork must be an HTTPS URL or an absolute local path');
}

export const kinds = ['movie', 'series', 'documentary', 'animation', 'short'] as const;
export type TitleKind = typeof kinds[number];

export function titleKind(value: unknown): TitleKind {
  const kind = text(value, 'kind', 20);
  if (!kinds.includes(kind as TitleKind)) invalid('Unknown title kind');
  return kind as TitleKind;
}

const metadataFields = {
  synopsis: (value: unknown) => text(value, 'synopsis', 5000, true),
  artwork,
  backdrop: artwork,
  genres: (value: unknown) => list(value, 'genres', 25, (entry) => text(entry, 'genre', 60)),
  cast: (value: unknown) => list(value, 'cast', 100, (entry) => text(entry, 'cast member', 120)),
  year: (value: unknown) => integer(value, 'year', 1870, 2200),
  runtime: (value: unknown) => integer(value, 'runtime in minutes', 1, 1440),
  language: (value: unknown) => text(value, 'language', 60),
  director: (value: unknown) => text(value, 'director', 300),
  rating: (value: unknown) => text(value, 'rating', 40),
  advisory: (value: unknown) => text(value, 'advisory', 1000),
  credits: (value: unknown) => text(value, 'credits', 1000),
} satisfies Record<string, (value: unknown) => unknown>;

export function titleMetadata(input: Record<string, unknown>) {
  return Object.fromEntries(Object.entries(metadataFields).flatMap(([key, parse]) => {
    if (!Object.hasOwn(input, key)) return [];
    return [[key, input[key] === null ? null : parse(input[key])]];
  }));
}
