// Preserve multiplicity until validation. Both the worker and the direct
// adapter must reject an ambiguous form before selecting a Task or Project.
export function singleValueForm(form: FormData) {
  const fields: Record<string, string> = Object.create(null);
  for (const [key, value] of form) {
    if (Object.hasOwn(fields, key) || typeof value !== 'string') throw Error(fieldError(key));
    fields[key] = value;
  }
  return fields;
}
function fieldError(key: string) {
  return key === 'taskId' ? 'Choose one task to update in Now.' : 'Submit one value per field.';
}

export function taskValues(input: Readonly<Record<string, string | readonly string[]>>) {
  const fields: Record<string, string> = Object.create(null);
  for (const [key, value] of Object.entries(input)) {
    if (typeof value !== 'string' && value.length !== 1) throw Error(fieldError(key));
    fields[key] = typeof value === 'string' ? value : value[0];
  }
  return fields;
}
