#!/usr/bin/env node
// Used by systemd units: notify-cli.mjs <event> <subject>   (body on stdin)
import fs from 'node:fs';
import { loadSettings } from './lib/settings.mjs';
import { sendMail, mailConfigured } from './lib/mail.mjs';

const [, , event, subject] = process.argv;
const s = loadSettings();
if (event === 'updateFailure' && !s.notify.updateFailure) process.exit(0);
if (event === 'updateSuccess' && !s.notify.updateSuccess) process.exit(0);
if (!mailConfigured(s)) { console.error('SMTP nicht konfiguriert – keine Mail gesendet.'); process.exit(2); }
const text = fs.readFileSync(0, 'utf8').slice(-20000);
try { await sendMail({ subject: `[${(await import('node:os')).hostname()}] ${subject}`, text }, s); console.log('Mail gesendet.'); }
catch (e) { console.error(`Mailversand fehlgeschlagen: ${e.message}`); process.exit(1); }
