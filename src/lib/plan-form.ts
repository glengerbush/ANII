import { page } from '$app/state';

// The layout remounts its children on plan replacement. Keep the identity
// captured at mount even when a save waits for another editor to flush.
export function planForms() {
  const planId = page.data.planId;
  return (taskKey?: string, form?: HTMLFormElement) => {
    const body = new FormData(form);
    body.set('planId', planId);
    if (!body.has('profileId')) body.set('profileId',String(page.data.activeProfile.id));
    if (taskKey) body.set('taskKey', taskKey);
    return body;
  };
}
