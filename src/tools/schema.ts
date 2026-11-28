export type ToolSchema = {
  type?: 'object' | 'string' | 'number' | 'integer' | 'boolean' | 'array';
  properties?: Record<string, ToolSchema>;
  required?: readonly string[];
  items?: ToolSchema;
  enum?: readonly unknown[];
  minimum?: number;
  maximum?: number;
  pattern?: string;
  description?: string;
};

export type SchemaIssue = { path: string; message: string };

function isType(type: NonNullable<ToolSchema['type']>, value: unknown): boolean {
  switch (type) {
    case 'object': return typeof value === 'object' && value !== null && !Array.isArray(value);
    case 'array': return Array.isArray(value);
    case 'string': return typeof value === 'string';
    case 'number': return typeof value === 'number' && Number.isFinite(value);
    case 'integer': return typeof value === 'number' && Number.isInteger(value);
    case 'boolean': return typeof value === 'boolean';
  }
}

export function validateToolSchema(schema: ToolSchema, value: unknown, path = ''): SchemaIssue[] {
  const at = path || '(root)';
  if (schema.type && !isType(schema.type, value)) {
    return [{ path: at, message: `expected ${schema.type}, got ${Array.isArray(value) ? 'array' : typeof value}` }];
  }
  const issues: SchemaIssue[] = [];
  if (schema.enum && !schema.enum.some((candidate) => Object.is(candidate, value))) {
    issues.push({ path: at, message: `must be one of ${schema.enum.map((candidate) => JSON.stringify(candidate)).join(' | ')}` });
  }
  if (typeof value === 'string') {
    if (schema.pattern) {
      let matches = false;
      try { matches = new RegExp(schema.pattern).test(value); } catch { matches = false; }
      if (!matches) issues.push({ path: at, message: `does not match ${schema.pattern}` });
    }
  }
  if (typeof value === 'number') {
    if (schema.minimum !== undefined && value < schema.minimum) issues.push({ path: at, message: `must be >= ${schema.minimum}` });
    if (schema.maximum !== undefined && value > schema.maximum) issues.push({ path: at, message: `must be <= ${schema.maximum}` });
  }
  if (Array.isArray(value) && schema.items) {
    value.forEach((item, index) => issues.push(...validateToolSchema(schema.items!, item, `${path}[${index}]`)));
  }
  if (schema.type === 'object' && value && typeof value === 'object' && !Array.isArray(value)) {
    const object = value as Record<string, unknown>;
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(object, key)) issues.push({ path: path ? `${path}.${key}` : key, message: 'is required' });
    }
    for (const [key, child] of Object.entries(schema.properties ?? {})) {
      if (Object.prototype.hasOwnProperty.call(object, key)) issues.push(...validateToolSchema(child, object[key], path ? `${path}.${key}` : key));
    }
  }
  return issues;
}

export function parseToolInput(
  schema: Record<string, unknown> | undefined,
  raw: unknown,
  coerce?: (raw: unknown) => { input: unknown } | null,
): { ok: true; input: unknown } | { ok: false; message: string; issues: SchemaIssue[] } {
  const coerced = coerce?.(raw) ?? null;
  const input = coerced === null ? raw : coerced.input;
  if (!schema || typeof schema !== 'object') return { ok: true, input };
  const issues = validateToolSchema(schema as ToolSchema, input);
  return issues.length === 0
    ? { ok: true, input }
    : { ok: false, message: issues.map((issue) => `${issue.path}: ${issue.message}`).join('; '), issues };
}
