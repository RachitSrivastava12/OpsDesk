// Explicit validation for the small JSON-Schema subset our tools and API use.
// Deliberately tiny: objects with string properties, enums, lengths, patterns and no extra keys.

export interface StringSchema {
  type: 'string';
  description?: string;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  enum?: readonly string[];
}

export interface ObjectSchema {
  type: 'object';
  properties: Record<string, StringSchema>;
  required?: readonly string[];
  additionalProperties: false;
}

/** Validates an optional integer field in [min, max]; pushes an error and returns undefined if invalid. */
export function optionalInt(body: Record<string, unknown>, key: string, min: number, max: number, errors: string[]): number | undefined {
  const v = body[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    errors.push(`"${key}" must be a whole number between ${min} and ${max}`);
    return undefined;
  }
  return v;
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: string[] };

export function validateObject<T = Record<string, string>>(schema: ObjectSchema, input: unknown): ValidationResult<T> {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) return { ok: false, errors: ['input must be an object'] };
  const errors: string[] = [];
  const value: Record<string, string> = {};
  for (const key of Object.keys(input)) if (!(key in schema.properties)) errors.push(`unexpected field "${key}"`);
  for (const [key, rule] of Object.entries(schema.properties)) {
    const raw = (input as Record<string, unknown>)[key];
    if (raw === undefined || raw === null) {
      if (schema.required?.includes(key)) errors.push(`"${key}" is required`);
      continue;
    }
    if (typeof raw !== 'string') {
      errors.push(`"${key}" must be a string`);
      continue;
    }
    const text = raw.trim();
    if (schema.required?.includes(key) && text.length === 0) errors.push(`"${key}" must not be empty`);
    if (rule.minLength !== undefined && text.length < rule.minLength) errors.push(`"${key}" must be at least ${rule.minLength} characters`);
    if (rule.maxLength !== undefined && text.length > rule.maxLength) errors.push(`"${key}" must be at most ${rule.maxLength} characters`);
    if (rule.pattern && text.length > 0 && !new RegExp(rule.pattern).test(text)) errors.push(`"${key}" has an invalid format`);
    if (rule.enum && !rule.enum.includes(text)) errors.push(`"${key}" must be one of: ${rule.enum.join(', ')}`);
    value[key] = text;
  }
  return errors.length ? { ok: false, errors } : { ok: true, value: value as T };
}
