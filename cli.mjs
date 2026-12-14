#!/usr/bin/env node
// claude-web user management:  claude-web user add|passwd|totp|del|list|logout-all <name>
import readline from 'node:readline';
import bcrypt from 'bcryptjs';
import QRCode from 'qrcode';
import { generateSecret, generateURI, verifySync } from 'otplib';
import { loadUsers, saveUsers } from './lib/store.mjs';

const [, , cmd, sub, name] = process.argv;

function ask(q, hidden = false) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) rl._writeToOutput = (s) => { if (s.includes(q)) process.stdout.write(s); };
    rl.question(q, (a) => { rl.close(); if (hidden) process.stdout.write('\n'); resolve(a); });
  });
}

async function newPassword() {
  for (;;) {
    const a = await ask('Passwort (min. 12 Zeichen): ', true);
    if (a.length < 12) { console.log('Zu kurz.'); continue; }
    const b = await ask('Wiederholen: ', true);
    if (a !== b) { console.log('Stimmt nicht überein.'); continue; }
    return bcrypt.hash(a, 12);
  }
}

async function newTotp(username) {
  const secret = generateSecret();
  const uri = generateURI({ secret, label: username, issuer: 'NovaClaude' });
  console.log('\nScanne diesen QR-Code mit der iPhone-Kamera / Passwörter-App / Authenticator:\n');
  console.log(await QRCode.toString(uri, { type: 'terminal', small: true }));
  console.log(`Oder manuell eingeben: ${secret}\n`);
  for (;;) {
    const code = (await ask('6-stelligen Code zur Bestätigung eingeben: ')).trim();
    if (verifySync({ secret, token: code, epochTolerance: 30 }).valid) return secret;
    console.log('Code falsch, nochmal.');
  }
}

const users = loadUsers();
if (cmd !== 'user') {
  console.log('Usage: claude-web user add|passwd|totp|del|list|logout-all <name>');
  process.exit(1);
}
if (sub === 'list') {
  for (const [u, d] of Object.entries(users)) console.log(`${u}\t(angelegt ${new Date(d.created).toLocaleString('de-DE')})`);
  process.exit(0);
}
if (!name || !/^[a-zA-Z0-9._-]{2,32}$/.test(name)) { console.log('Gültigen Benutzernamen angeben.'); process.exit(1); }

if (sub === 'add') {
  if (users[name]) { console.log('Existiert bereits.'); process.exit(1); }
  const passwordHash = await newPassword();
  const totpSecret = await newTotp(name);
  users[name] = { passwordHash, totpSecret, created: Date.now() };
} else if (!users[name]) {
  console.log('Unbekannter Benutzer.'); process.exit(1);
} else if (sub === 'passwd') {
  users[name].passwordHash = await newPassword();
  users[name].sessionsValidAfter = Date.now();
} else if (sub === 'totp') {
  users[name].totpSecret = await newTotp(name);
  users[name].sessionsValidAfter = Date.now();
} else if (sub === 'pin') {
  for (;;) {
    const a = (await ask('Neue PIN (6 bis 12 Ziffern): ', true)).trim();
    if (!/^\d{6,12}$/.test(a)) { console.log('Ungültig.'); continue; }
    users[name].pinHash = await bcrypt.hash(a, 12);
    break;
  }
} else if (sub === 'logout-all') {
  users[name].sessionsValidAfter = Date.now();
} else if (sub === 'del') {
  delete users[name];
} else {
  console.log('Unbekannter Befehl.'); process.exit(1);
}
saveUsers(users);
console.log('Gespeichert. (Laufender Dienst übernimmt das sofort.)');
