import type Database from 'better-sqlite3';

export interface MessageTemplate {
  id: number;
  owner: string;
  name: string;
  body_text: string | null;
  language: string;
  variable_count: number;
  personalize_name: number;
  media_path?: string;
  media_mime_type?: string;
  /** JSON TemplateVariant[]; when set, each recipient gets ONE variant at random (with its own image). */
  variants?: string | null;
}

/** One message variation with its own (optional) image. body uses {{1}} for the recipient's name. */
export interface TemplateVariant {
  body: string;
  media_path?: string | null;
  media_mime_type?: string | null;
}

/** Parsed variants of a template, or [] when it has none (old single-message templates). */
export function getTemplateVariants(template: Pick<MessageTemplate, 'variants'>): TemplateVariant[] {
  if (!template.variants) return [];
  try {
    const parsed = JSON.parse(template.variants);
    return Array.isArray(parsed) ? parsed.filter((v) => v && typeof v.body === 'string') : [];
  } catch {
    return [];
  }
}

export interface RegisterTemplateInput {
  name: string;
  language?: string;
  variableCount?: number;
  /** Free text with {{1}}, {{2}}, ... placeholders -- the literal message sent. */
  bodyText: string;
  /** If true, {{1}} is auto-filled per recipient from contacts.name at send time instead of a fixed campaign-wide value. */
  personalizeName?: boolean;
  mediaPath?: string;
  mediaMimeType?: string;
  variants?: TemplateVariant[];
}

/** Registers a template scoped to owner. bodyText IS the actual message that gets sent. */
export function registerTemplate(db: Database.Database, owner: string, input: RegisterTemplateInput): MessageTemplate {
  const info = db
    .prepare(`INSERT INTO templates (owner, name, body_text, language, variable_count, personalize_name, media_path, media_mime_type, variants) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(owner, input.name, input.bodyText, input.language ?? 'en_US', input.variableCount ?? 0, input.personalizeName ? 1 : 0, input.mediaPath ?? null, input.mediaMimeType ?? null,
      input.variants && input.variants.length > 0 ? JSON.stringify(input.variants) : null);
  return getTemplateById(db, owner, info.lastInsertRowid as number)!;
}

export function getTemplateById(db: Database.Database, owner: string, id: number): MessageTemplate | undefined {
  return db.prepare('SELECT * FROM templates WHERE id = ? AND owner = ?').get(id, owner) as MessageTemplate | undefined;
}

export function getTemplateByName(db: Database.Database, owner: string, name: string): MessageTemplate | undefined {
  return db.prepare('SELECT * FROM templates WHERE owner = ? AND name = ?').get(owner, name) as MessageTemplate | undefined;
}

export function listTemplates(db: Database.Database, owner: string): MessageTemplate[] {
  return db.prepare('SELECT * FROM templates WHERE owner = ? ORDER BY id').all(owner) as MessageTemplate[];
}
