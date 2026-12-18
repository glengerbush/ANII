import { checkAiConnection } from './ai';
import { database } from './db';
import { getSettings, normalizeAiUrl, saveSettings, type Sqlite } from './repository';

const fields = {
  focusLayout: 'focus_layout', theme: 'theme', timezone: 'timezone',
  currentPriorities: 'current_priorities', aiUrl: 'ai_url', model: 'model',
  aiTimeout: 'ai_timeout_seconds', dailyCapacity: 'daily_capacity_minutes', deadlineBuffer: 'deadline_buffer_days',
};

export async function savePreferences(form: FormData, db: Sqlite = database.sqlite) {
  const values: Record<string, string> = {};
  for (const [field, key] of Object.entries(fields))
    if (form.has(field)) values[key] = String(form.get(field));

  if (!form.has('aiUrl') && !form.has('model')) return saveSettings(values, db);

  const before = getSettings(db);
  const url = normalizeAiUrl(values.ai_url ?? before.ai_url);
  const model = values.model ?? before.model;
  const original = normalizeAiUrl(before.ai_url);
  if (url === original && model === before.model) return saveSettings(values, db);

  const stale = 'AI server or model changed. Reload Settings and review the selection.';
  if ((form.has('originalAiUrl') && normalizeAiUrl(String(form.get('originalAiUrl'))) !== original) ||
      (form.has('originalModel') && form.get('originalModel') !== before.model)) throw Error(stale);

  // Discovery may span another save. Keep the network outside the write
  // transaction, then compare both halves of the pair under the same lock.
  const connection = await checkAiConnection(url);
  if (!connection.ok) throw Error(connection.message);
  if (!connection.models.includes(model))
    throw Error('The selected model is not installed. Refresh the model list and choose an available model.');

  db.transaction(() => {
    const current = getSettings(db);
    const address = normalizeAiUrl(current.ai_url);
    const unchanged = address === original && current.model === before.model;
    const alreadySaved = address === url && current.model === model;
    if (!unchanged && !alreadySaved) throw Error(stale);
    saveSettings(values, db);
  }).immediate();
}
