const NOTES: ReadonlySet<string> = new Set([
  'description',
  'title',
  'default',
  'examples',
  'format',
  '$schema',
]);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const TYPES: Readonly<Record<string, (value: unknown) => boolean>> = {
  string: (value) => typeof value === 'string',
  number: (value) => typeof value === 'number' && Number.isFinite(value),
  integer: Number.isInteger,
  boolean: (value) => typeof value === 'boolean',
  null: (value) => value === null,
  array: Array.isArray,
  object: isObject,
};

const listed = (value: unknown): readonly unknown[] => (Array.isArray(value) ? value : [value]);

/**
 * Whether data a drive sent with `finish` is what want.data asks for. A keyword this check does not know, and an
 * object whose fields the schema does not name, count as "no": data nobody checked is never returned, the extract
 * reads the page instead.
 */
export function fits(schema: unknown, value: unknown): boolean {
  if (schema === true) return true;
  if (!isObject(schema)) return false;
  if (schema['type'] === 'object' && !isObject(schema['properties'])) return false;
  return Object.entries(schema).every(([key, rule]) => {
    if (NOTES.has(key)) return true;
    switch (key) {
      case 'type':
        return listed(rule).some((type) => TYPES[String(type)]?.(value) === true);
      case 'enum':
        return listed(rule).includes(value);
      case 'const':
        return rule === value;
      case 'anyOf':
        return listed(rule).some((option) => fits(option, value));
      case 'properties':
        return (
          !isObject(value) ||
          (isObject(rule) &&
            Object.entries(rule).every(
              ([name, inner]) => !Object.hasOwn(value, name) || fits(inner, value[name]),
            ))
        );
      case 'required':
        return !isObject(value) || listed(rule).every((name) => Object.hasOwn(value, String(name)));
      case 'additionalProperties': {
        if (!isObject(value)) return true;
        const known = isObject(schema['properties']) ? schema['properties'] : {};
        return Object.entries(value).every(
          ([name, inner]) => Object.hasOwn(known, name) || fits(rule, inner),
        );
      }
      case 'items':
        return !Array.isArray(value) || value.every((item) => fits(rule, item));
      case 'minItems':
        return !Array.isArray(value) || value.length >= Number(rule);
      case 'maxItems':
        return !Array.isArray(value) || value.length <= Number(rule);
      case 'minimum':
        return typeof value !== 'number' || value >= Number(rule);
      case 'maximum':
        return typeof value !== 'number' || value <= Number(rule);
      case 'minLength':
        return typeof value !== 'string' || value.length >= Number(rule);
      case 'maxLength':
        return typeof value !== 'string' || value.length <= Number(rule);
      default:
        return false;
    }
  });
}

/**
 * The schema as strict structured output takes it: every object closed, every field required, and a field the caller
 * left optional may be null instead (asAsked takes it out again). A caller writes an ordinary JSON schema; sent as it
 * is, the model refuses it. An object whose fields it does not name has no strict form and stays as it is.
 */
export function strictSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(strictSchema);
  if (!isObject(schema)) return schema;
  const { format, ...rest } = schema;
  const strict: Record<string, unknown> = { ...rest };
  // Only some formats are taken; in the description every one is read.
  if (typeof format === 'string')
    strict['description'] = [rest['description'], `Format: ${format}.`].filter(Boolean).join(' ');
  for (const key of ['items', 'anyOf']) if (key in rest) strict[key] = strictSchema(rest[key]);
  const { properties, additionalProperties: more } = rest;
  if (!isObject(properties) || isObject(more)) return strict;
  const required = listed(rest['required'] ?? []);
  strict['properties'] = Object.fromEntries(
    Object.entries(properties).map(([name, inner]) => {
      const field = strictSchema(inner);
      const open = required.includes(name) || fits(inner, null);
      return [name, open ? field : { anyOf: [field, { type: 'null' }] }];
    }),
  );
  strict['required'] = Object.keys(properties);
  strict['additionalProperties'] = false;
  return strict;
}

/** An answer to strictSchema(schema) as the caller's own schema has it: an optional field without a value is left out. */
export function asAsked(schema: unknown, value: unknown): unknown {
  if (!isObject(schema)) return value;
  if (Array.isArray(schema['anyOf'])) {
    const options = schema['anyOf'].map((option: unknown) => ({
      option,
      read: asAsked(option, value),
    }));
    return options.find(({ option, read }) => fits(option, read))?.read ?? value;
  }
  if (Array.isArray(value)) return value.map((item) => asAsked(schema['items'], item));
  const { properties } = schema;
  if (!isObject(value) || !isObject(properties)) return value;
  const required = listed(schema['required'] ?? []);
  return Object.fromEntries(
    Object.entries(value)
      .filter(
        ([name, inner]) =>
          inner !== null || required.includes(name) || fits(properties[name], null),
      )
      .map(([name, inner]) => [name, asAsked(properties[name], inner)]),
  );
}

/** Whether there is anything in it: null, blank text, and lists and objects of only such hold nothing (0 and false do). */
export function hasValue(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === 'string') return value.trim() !== '';
  return typeof value !== 'object' || Object.values(value).some(hasValue);
}

/** The fields of data that hold nothing, by path, the ones its schema names and it leaves out included. */
export function emptyFields(
  schema: Readonly<Record<string, unknown>> | undefined,
  value: unknown,
  path = '',
): string[] {
  const named = (schema?.['properties'] ?? {}) as Readonly<Record<string, Record<string, unknown>>>;
  if (Array.isArray(value) && value.length)
    return value.flatMap((item, index) =>
      emptyFields(schema?.['items'] as typeof schema, item, `${path}[${String(index)}]`),
    );
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    const fields = value as Readonly<Record<string, unknown>>;
    const keys = [...new Set([...Object.keys(named), ...Object.keys(fields)])];
    if (keys.length)
      return keys.flatMap((key) =>
        emptyFields(named[key], fields[key], path ? `${path}.${key}` : key),
      );
  }
  return hasValue(value) ? [] : [path || 'result'];
}
