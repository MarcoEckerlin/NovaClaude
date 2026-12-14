// SMTP mail sending via nodemailer, configured through the settings page.
import nodemailer from 'nodemailer';
import { loadSettings } from './settings.mjs';

export function mailConfigured(s = loadSettings()) {
  return !!(s.smtp.host && s.smtp.from);
}

function transport(smtp) {
  return nodemailer.createTransport({
    host: smtp.host,
    port: Number(smtp.port) || 587,
    secure: smtp.security === 'ssl',
    requireTLS: smtp.security === 'starttls',
    ignoreTLS: smtp.security === 'none',
    auth: smtp.user ? { user: smtp.user, pass: smtp.pass } : undefined,
    connectionTimeout: 15e3, greetingTimeout: 15e3, socketTimeout: 30e3,
  });
}

export async function sendMail({ to, subject, text }, settings = loadSettings()) {
  if (!mailConfigured(settings)) throw new Error('SMTP ist nicht eingerichtet (Einstellungen → E-Mail).');
  const rcpt = to || settings.smtp.to;
  if (!rcpt) throw new Error('Kein Empfänger angegeben.');
  return transport(settings.smtp).sendMail({ from: settings.smtp.from, to: rcpt, subject, text });
}
