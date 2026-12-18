import { randomId } from './offline/store';

export function captureKey(plan: string, actor: string, editor: string) {
  return `anii:capture:v2:${plan}:${actor}:${editor}:`;
}

// sessionStorage survives reload. New tabs can inherit a copy of the opener's
// sessionStorage, so allocate a fresh editor on an initial external navigation.
export function captureEditor() {
  const key = 'anii:capture-editor';
  try {
    const previous = sessionStorage.getItem(key);
    const navigation = performance.getEntriesByType('navigation')[0] as PerformanceNavigationTiming;
    if (previous && (navigation?.type !== 'navigate' || (!window.opener)))
      return previous;
    const id = randomId();
    sessionStorage.setItem(key, id);
    return id;
  } catch { return randomId(); }
}

export class CaptureDraft {
  revision = '';
  text = '';
  constructor(readonly prefix: string, private storage: Pick<Storage,'length'|'key'|'getItem'|'setItem'|'removeItem'>) {
    for(let i=0; i<storage.length; i++){
      const key=storage.key(i);
      if(key?.startsWith(prefix) && key>this.revision) this.revision=key;
    }
    if(this.revision) this.text=storage.getItem(this.revision)??'';
  }
  update(text: string) {
    const old = this.revision;
    const revision = text ? this.prefix + Date.now() + ':' + randomId() : '';
    if(revision) this.storage.setItem(revision,text);
    this.revision=revision;
    this.text=text;
    if(old) this.storage.removeItem(old);
  }
  saved(revision: string) {
    if(revision) this.storage.removeItem(revision);
    if(this.revision!==revision) return false;
    this.revision='';
    this.text='';
    return true;
  }
}
