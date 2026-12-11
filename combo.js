// Сочетание по физической клавише (e.code), чтобы работало и в русской раскладке: 'Ctrl+Alt+ArrowUp'
function mgCombo(e) {
  if (/^(Control|Alt|Shift|Meta|OS|CapsLock|Fn)/.test(e.code) || !e.code) return null;
  return [e.ctrlKey && 'Ctrl', e.altKey && 'Alt', e.shiftKey && 'Shift', e.metaKey && 'Meta', e.code].filter(Boolean).join('+');
}
