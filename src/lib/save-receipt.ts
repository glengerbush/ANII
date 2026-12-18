import { deserialize } from '$app/forms';

// Once a write has a successful receipt, a failed refresh must never invite
// a second write. The caller still owns focus, dialog and scroll behavior.
export async function submitChange(
  action: string, body: FormData,
  refresh: (data?: Record<string, unknown>) => Promise<void> | void,
) {
  let data;
  try {
    const response = await fetch(action, { method: 'POST', body, headers: { 'x-sveltekit-action': 'true' } });
    const result = deserialize(await response.text());
    if (result.type === 'failure')
      return { saved: false, error: String(result.data?.error ?? 'Could not save this change.') };
    if (result.type !== 'success') throw Error('No receipt');
    data = result.data;
  } catch {
    return { saved: false, error: 'Could not confirm this change. Check your connection and refresh before trying again.' };
  }
  try {
    await refresh(data);
    return { saved: true, error: '' };
  } catch {
    return { saved: true, error: 'Change saved. Refresh the page to see it.' };
  }
}
