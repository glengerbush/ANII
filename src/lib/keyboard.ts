// Some browsers clear isComposing before the IME's final Enter keydown.
export function composingText(event: KeyboardEvent) {
  return event.isComposing || event.keyCode === 229;
}
