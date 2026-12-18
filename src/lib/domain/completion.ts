type Profile = { id: number; key: string; created_at: string };

// A live action sees today's Profiles. A replay uses the exact public keys the
// author saw, or the original action day for changes predating that snapshot.
export function completionRecipients(
  profiles: Profile[], actor: number, day: string, seen: string[] | 'live' | undefined,
  registered: (profile: Profile) => string, visible: (id: number) => boolean,
) {
  const keys = Array.isArray(seen) ? new Set(seen) : undefined;
  const recipients = [actor];
  for (const profile of profiles) {
    if (profile.id === actor) continue;
    const known = seen === 'live' || (keys ? keys.has(profile.key) : registered(profile) <= day);
    if (known && visible(profile.id)) recipients.push(profile.id);
  }
  return recipients;
}

export function registrationInstant(timestamp: string) {
  return new Date(timestamp.replace(' ', 'T') + 'Z');
}
