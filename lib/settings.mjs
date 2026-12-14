// Server-wide settings (SMTP, notifications, update schedule) in DATA_DIR/settings.json.
import path from 'node:path';
import { DATA_DIR, readJson, writeJson } from './store.mjs';

const FILE = path.join(DATA_DIR, 'settings.json');
export const DEFAULTS = {
  baseUrl: '',
  smtp: { host: '', port: 587, security: 'starttls', user: '', pass: '', from: '', to: '' },
  notify: { updateFailure: true, updateSuccess: false, loginAlert: false },
  update: { enabled: true, time: '04:00' },
};

export function loadSettings() {
  const s = readJson(FILE, {}) || {};
  return {
    baseUrl: s.baseUrl || DEFAULTS.baseUrl,
    smtp: { ...DEFAULTS.smtp, ...(s.smtp || {}) },
    notify: { ...DEFAULTS.notify, ...(s.notify || {}) },
    update: { ...DEFAULTS.update, ...(s.update || {}) },
  };
}
export const saveSettings = (s) => writeJson(FILE, s);

// Never send the SMTP password to the browser.
export function publicSettings(s) {
  const { pass, ...smtp } = s.smtp;
  return { ...s, smtp: { ...smtp, passSet: !!pass } };
}
