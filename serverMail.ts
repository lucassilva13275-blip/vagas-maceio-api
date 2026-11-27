import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { Request } from 'express';
import { initializeApp, getApp, getApps } from 'firebase-admin/app';
import { getAuth } from 'firebase-admin/auth';
import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import nodemailer, { type SendMailOptions } from 'nodemailer';
import MailComposer from 'nodemailer/lib/mail-composer/index.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MASTER_GERENTE_EMAIL = 'lucas.silva13275@gmail.com';
const DEFAULT_MAILBOX_EMAIL = 'contato@vagasmaceio.com';
const DEFAULT_IMAP_HOST = 'imap.hostinger.com';
const DEFAULT_IMAP_PORT = 993;
const DEFAULT_SMTP_HOST = 'smtp.hostinger.com';
const DEFAULT_SMTP_PORT = 465;

interface FirebaseAppletConfig {
  projectId: string;
  firestoreDatabaseId?: string;
}

function loadFirebaseAppletConfig(): FirebaseAppletConfig {
  try {
    const raw = fs.readFileSync(path.join(__dirname, 'firebase-applet-config.json'), 'utf8');
    const parsed = JSON.parse(raw) as Partial<FirebaseAppletConfig>;
    return {
      projectId: parsed.projectId || '',
      firestoreDatabaseId: parsed.firestoreDatabaseId || '(default)',
    };
  } catch {
    return { projectId: '', firestoreDatabaseId: '(default)' };
  }
}

function getFirebaseAdminAuth() {
  const cfg = loadFirebaseAppletConfig();
  if (!cfg.projectId || cfg.projectId === 'remixed-project-id') {
    throw new Error('Firebase projectId is not configured.');
  }
  const adminApp = getApps().length ? getApp() : initializeApp({ projectId: cfg.projectId });
  return { adminAuth: getAuth(adminApp), cfg };
}

export interface VerifiedGerente {
  uid: string;
  email: string;
}

export async function verifyGerenteRequest(req: Request): Promise<VerifiedGerente> {
  const authHeader = req.headers.authorization || '';
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  const idToken = match?.[1]?.trim();

  if (!idToken) {
    throw Object.assign(new Error('Autenticação obrigatória para acessar a caixa de e-mail.'), { statusCode: 401 });
  }

  let decoded;
  let cfg: FirebaseAppletConfig;
  try {
    const firebase = getFirebaseAdminAuth();
    cfg = firebase.cfg;
    decoded = await firebase.adminAuth.verifyIdToken(idToken);
  } catch {
    throw Object.assign(new Error('Sessão do Gerente expirada ou inválida. Faça login novamente com o Google.'), {
      statusCode: 401,
    });
  }

  const email = (decoded.email || '').trim().toLowerCase();
  if (!decoded.email_verified || !email) {
    throw Object.assign(new Error('Sua conta Google precisa estar com o e-mail verificado.'), { statusCode: 403 });
  }

  if (email === MASTER_GERENTE_EMAIL) {
    return { uid: decoded.uid, email };
  }

  // Delegated Gerente check via Firestore REST using the caller's own ID token (no IAM needed)
  try {
    const dbId = encodeURIComponent(cfg.firestoreDatabaseId || '(default)');
    const uid = encodeURIComponent(decoded.uid);
    const url = `https://firestore.googleapis.com/v1/projects/${encodeURIComponent(cfg.projectId)}/databases/${dbId}/documents/admins/${uid}`;
    const resp = await fetch(url, {
      headers: { Authorization: `Bearer ${idToken}` },
    });
    if (resp.ok) {
      return { uid: decoded.uid, email };
    }
  } catch {
    // Fall through to 403
  }

  throw Object.assign(new Error('Apenas o perfil Gerente tem permissão para acessar esta caixa de e-mail.'), {
    statusCode: 403,
  });
}

export interface HostingerMailConfig {
  configured: boolean;
  user: string;
  pass: string;
  imapHost: string;
  imapPort: number;
  smtpHost: string;
  smtpPort: number;
  missingVars: string[];
}

export function getHostingerMailConfig(): HostingerMailConfig {
  const user = (process.env.HOSTINGER_MAIL_USER || '').trim() || DEFAULT_MAILBOX_EMAIL;
  const pass = (process.env.HOSTINGER_MAIL_PASS || '').trim();
  const imapHost = (process.env.HOSTINGER_IMAP_HOST || '').trim() || DEFAULT_IMAP_HOST;
  const imapPortRaw = Number(process.env.HOSTINGER_IMAP_PORT);
  const imapPort = Number.isFinite(imapPortRaw) && imapPortRaw > 0 && imapPortRaw <= 65535 ? imapPortRaw : DEFAULT_IMAP_PORT;
  const smtpHost = (process.env.HOSTINGER_SMTP_HOST || '').trim() || DEFAULT_SMTP_HOST;
  const smtpPortRaw = Number(process.env.HOSTINGER_SMTP_PORT);
  const smtpPort = Number.isFinite(smtpPortRaw) && smtpPortRaw > 0 && smtpPortRaw <= 65535 ? smtpPortRaw : DEFAULT_SMTP_PORT;

  const missingVars: string[] = [];
  if (!pass) {
    missingVars.push('HOSTINGER_MAIL_PASS');
  }

  return {
    configured: Boolean(user && pass),
    user,
    pass,
    imapHost,
    imapPort,
    smtpHost,
    smtpPort,
    missingVars,
  };
}

export type MailFolderKey = 'INBOX' | 'SENT' | 'TRASH';

export function parseFolderKey(raw: unknown): MailFolderKey {
  const upper = typeof raw === 'string' ? raw.trim().toUpperCase() : 'INBOX';
  if (upper === 'SENT') return 'SENT';
  if (upper === 'TRASH') return 'TRASH';
  return 'INBOX';
}

function createImapClient(cfg: HostingerMailConfig): ImapFlow {
  return new ImapFlow({
    host: cfg.imapHost,
    port: cfg.imapPort,
    secure: cfg.imapPort === 993,
    auth: {
      user: cfg.user,
      pass: cfg.pass,
    },
    logger: false,
    connectionTimeout: 12_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
}

function createSmtpTransport(cfg: HostingerMailConfig) {
  return nodemailer.createTransport({
    host: cfg.smtpHost,
    port: cfg.smtpPort,
    secure: cfg.smtpPort === 465,
    auth: {
      user: cfg.user,
      pass: cfg.pass,
    },
    connectionTimeout: 12_000,
    greetingTimeout: 10_000,
    socketTimeout: 20_000,
  });
}

async function resolveMailboxPath(client: ImapFlow, folder: MailFolderKey): Promise<string | null> {
  if (folder === 'INBOX') return 'INBOX';

  const list = await client.list();
  if (folder === 'SENT') {
    const bySpecial = list.find((m) => m.specialUse === '\\Sent');
    if (bySpecial) return bySpecial.path;
    const byName = list.find((m) => /^(INBOX\.)?(Sent|Enviados|Sent Items|Sent Messages)$/i.test(m.path));
    return byName ? byName.path : null;
  }

  const bySpecial = list.find((m) => m.specialUse === '\\Trash');
  if (bySpecial) return bySpecial.path;
  const byName = list.find((m) => /^(INBOX\.)?(Trash|Lixeira|Deleted|Deleted Items)$/i.test(m.path));
  return byName ? byName.path : null;
}

export function isValidEmailAddress(email: string): boolean {
  if (!email || email.length > 254 || /[\r\n<>]/.test(email)) return false;
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

function stripHeaderControls(value: unknown, maxLen: number): string {
  if (typeof value !== 'string') return '';
  return value.replace(/[\r\n]+/g, ' ').trim().slice(0, maxLen);
}

function htmlToSafePlainText(html: string): string {
  return html
    .replace(/<head[\s\S]*?<\/head>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<(br|hr)\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|li|tr|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function mapMailError(err: unknown): { status: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err || '');
  const lower = raw.toLowerCase();

  if (
    lower.includes('authentication') ||
    lower.includes('invalid credentials') ||
    lower.includes('eauth') ||
    lower.includes('535') ||
    lower.includes('command failed') && lower.includes('login')
  ) {
    return {
      status: 401,
      message:
        'Usuário ou senha do e-mail da Hostinger recusados. Confira HOSTINGER_MAIL_USER e HOSTINGER_MAIL_PASS em Settings > Secrets.',
    };
  }

  if (
    lower.includes('enotfound') ||
    lower.includes('econnrefused') ||
    lower.includes('etimedout') ||
    lower.includes('timeout') ||
    lower.includes('socket')
  ) {
    return {
      status: 502,
      message:
        'Não foi possível conectar aos servidores da Hostinger agora. Verifique se o IMAP/SMTP está ativo na sua conta Hostinger e tente novamente.',
    };
  }

  return {
    status: 500,
    message: 'Erro ao comunicar com a caixa de e-mail da Hostinger. Tente novamente em instantes.',
  };
}

export async function verifyHostingerConnection(cfg: HostingerMailConfig) {
  const client = createImapClient(cfg);
  try {
    await client.connect();
    const status = await client.status('INBOX', { messages: true, unseen: true });
    const statusObj = status && typeof status === 'object' ? status : null;
    await client.logout();

    const transporter = createSmtpTransport(cfg);
    await transporter.verify();

    return {
      ok: true,
      inboxTotal: statusObj?.messages ?? 0,
      inboxUnread: statusObj?.unseen ?? 0,
    };
  } finally {
    try {
      if (!client.idling) {
        client.close();
      }
    } catch {
      // Ignore cleanup errors
    }
  }
}

export interface MailSummaryItem {
  uid: number;
  folder: MailFolderKey;
  subject: string;
  fromName: string;
  fromEmail: string;
  toEmail: string;
  date: string;
  seen: boolean;
  size: number;
  hasAttachments: boolean;
}

export async function listMailboxMessages(
  cfg: HostingerMailConfig,
  folder: MailFolderKey,
  limit = 25
): Promise<{
  folder: MailFolderKey;
  mailboxFound: boolean;
  total: number;
  unreadCount: number;
  messages: MailSummaryItem[];
}> {
  const client = createImapClient(cfg);
  try {
    await client.connect();
    const mailboxPath = await resolveMailboxPath(client, folder);
    if (!mailboxPath) {
      await client.logout();
      return {
        folder,
        mailboxFound: false,
        total: 0,
        unreadCount: 0,
        messages: [],
      };
    }

    const statusInfo = await client.status('INBOX', { unseen: true });
    const unseenCount = statusInfo && typeof statusInfo === 'object' ? (statusInfo.unseen ?? 0) : 0;
    const lock = await client.getMailboxLock(mailboxPath);
    try {
      const mailboxInfo = client.mailbox;
      const total = mailboxInfo && typeof mailboxInfo !== 'boolean' ? mailboxInfo.exists || 0 : 0;
      if (total === 0) {
        return {
          folder,
          mailboxFound: true,
          total: 0,
          unreadCount: unseenCount,
          messages: [],
        };
      }

      const safeLimit = Math.min(40, Math.max(1, limit));
      const startSeq = Math.max(1, total - safeLimit + 1);
      const range = `${startSeq}:${total}`;

      const items: MailSummaryItem[] = [];
      for await (const msg of client.fetch(range, {
        uid: true,
        flags: true,
        envelope: true,
        internalDate: true,
        size: true,
        bodyStructure: true,
      })) {
        const fromFirst = msg.envelope?.from?.[0];
        const toFirst = msg.envelope?.to?.[0];
        const fromEmail = fromFirst?.address || '';
        const fromName = fromFirst?.name || fromEmail || 'Remetente desconhecido';
        const toEmail = toFirst?.address || cfg.user;

        const hasAttachments = bodyStructureHasAttachment(
          msg.bodyStructure as Parameters<typeof bodyStructureHasAttachment>[0]
        );

        const rawDate = msg.envelope?.date || msg.internalDate || new Date();
        items.push({
          uid: msg.uid,
          folder,
          subject: (msg.envelope?.subject || '(Sem assunto)').trim(),
          fromName,
          fromEmail,
          toEmail,
          date: rawDate instanceof Date ? rawDate.toISOString() : new Date(rawDate).toISOString(),
          seen: Boolean(msg.flags?.has('\\Seen')),
          size: msg.size || 0,
          hasAttachments,
        });
      }

      items.sort((a, b) => new Date(b.date).getTime() - new Date(a.date).getTime());

      return {
        folder,
        mailboxFound: true,
        total,
        unreadCount: unseenCount,
        messages: items,
      };
    } finally {
      lock.release();
    }
  } finally {
    try {
      await client.logout();
    } catch {
      client.close();
    }
  }
}

export interface MailDetailItem {
  uid: number;
  folder: MailFolderKey;
  subject: string;
  fromName: string;
  fromEmail: string;
  replyToEmail: string;
  to: string[];
  cc: string[];
  date: string;
  seen: boolean;
  messageId: string;
  references: string[];
  textBody: string;
  attachments: Array<{
    index: number;
    filename: string;
    contentType: string;
    size: number;
  }>;
}

interface BodyStructureNode {
  disposition?: string;
  childNodes?: BodyStructureNode[];
}

function bodyStructureHasAttachment(node?: BodyStructureNode): boolean {
  if (!node) return false;
  if (node.disposition && node.disposition.toLowerCase() === 'attachment') {
    return true;
  }
  if (Array.isArray(node.childNodes)) {
    return node.childNodes.some((child) => bodyStructureHasAttachment(child));
  }
  return false;
}

function sanitizeAttachmentFilename(raw: string | undefined): string {
  const cleaned = (raw || 'anexo')
    .replace(/[\r\n\0"\\/]+/g, '_')
    .trim()
    .slice(0, 180);
  return cleaned || 'anexo';
}

function resolveSafeAttachmentMime(rawMime: string | undefined, filename: string): {
  mime: string;
  previewable: boolean;
} {
  const lower = (rawMime || '').split(';')[0].trim().toLowerCase();
  const lowerName = filename.toLowerCase();

  if (lower === 'application/pdf' || (lower === 'application/octet-stream' && lowerName.endsWith('.pdf'))) {
    return { mime: 'application/pdf', previewable: true };
  }
  if (lower === 'image/png' || (lower === 'application/octet-stream' && lowerName.endsWith('.png'))) {
    return { mime: 'image/png', previewable: true };
  }
  if (
    lower === 'image/jpeg' ||
    lower === 'image/jpg' ||
    (lower === 'application/octet-stream' && (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')))
  ) {
    return { mime: 'image/jpeg', previewable: true };
  }
  if (lower === 'image/webp' || (lower === 'application/octet-stream' && lowerName.endsWith('.webp'))) {
    return { mime: 'image/webp', previewable: true };
  }
  if (lower === 'image/gif' || (lower === 'application/octet-stream' && lowerName.endsWith('.gif'))) {
    return { mime: 'image/gif', previewable: true };
  }

  // Block inline rendering of HTML/SVG/scripts by forcing download-safe binary MIME
  return { mime: 'application/octet-stream', previewable: false };
}

export async function getMailboxMessageDetail(
  cfg: HostingerMailConfig,
  folder: MailFolderKey,
  uid: number
): Promise<MailDetailItem | null> {
  const client = createImapClient(cfg);
  try {
    await client.connect();
    const mailboxPath = await resolveMailboxPath(client, folder);
    if (!mailboxPath) return null;

    const lock = await client.getMailboxLock(mailboxPath);
    try {
      const fetched = await client.fetchOne(
        String(uid),
        {
          uid: true,
          flags: true,
          source: true,
        },
        { uid: true }
      );

      if (!fetched || typeof fetched === 'boolean' || !fetched.source) {
        return null;
      }

      const parsed = await simpleParser(fetched.source);
      const fromVal = parsed.from?.value?.[0];
      const replyToVal = parsed.replyTo?.value?.[0];

      const toList: string[] = [];
      if (parsed.to) {
        const toObjs = Array.isArray(parsed.to) ? parsed.to : [parsed.to];
        for (const group of toObjs) {
          for (const addr of group.value || []) {
            if (addr.address) toList.push(addr.address);
          }
        }
      }

      const ccList: string[] = [];
      if (parsed.cc) {
        const ccObjs = Array.isArray(parsed.cc) ? parsed.cc : [parsed.cc];
        for (const group of ccObjs) {
          for (const addr of group.value || []) {
            if (addr.address) ccList.push(addr.address);
          }
        }
      }

      const rawText = (parsed.text || '').trim();
      const rawHtml = typeof parsed.html === 'string' ? parsed.html : '';
      const safeBody = rawText || (rawHtml ? htmlToSafePlainText(rawHtml) : '(Mensagem sem conteúdo de texto)');

      const refs: string[] = [];
      if (typeof parsed.references === 'string') {
        refs.push(parsed.references);
      } else if (Array.isArray(parsed.references)) {
        refs.push(...parsed.references);
      }
      if (parsed.messageId && !refs.includes(parsed.messageId)) {
        refs.push(parsed.messageId);
      }

      if (!fetched.flags?.has('\\Seen')) {
        await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
      }

      return {
        uid,
        folder,
        subject: (parsed.subject || '(Sem assunto)').trim(),
        fromName: fromVal?.name || fromVal?.address || 'Remetente desconhecido',
        fromEmail: fromVal?.address || '',
        replyToEmail: replyToVal?.address || fromVal?.address || '',
        to: toList,
        cc: ccList,
        date: (parsed.date || new Date()).toISOString(),
        seen: true,
        messageId: parsed.messageId || '',
        references: refs,
        textBody: safeBody.slice(0, 60_000),
        attachments: (parsed.attachments || []).map((att, idx) => {
          const filename = sanitizeAttachmentFilename(att.filename);
          const { mime } = resolveSafeAttachmentMime(att.contentType, filename);
          return {
            index: idx,
            filename,
            contentType: mime !== 'application/octet-stream' ? mime : (att.contentType || 'application/octet-stream'),
            size: att.size || 0,
          };
        }),
      };
    } finally {
      lock.release();
    }
  } finally {
    try {
      await client.logout();
    } catch {
      client.close();
    }
  }
}

export interface MailAttachmentPayload {
  filename: string;
  contentType: string;
  previewable: boolean;
  content: Buffer;
}

export async function getMailboxAttachment(
  cfg: HostingerMailConfig,
  folder: MailFolderKey,
  uid: number,
  attachmentIndex: number
): Promise<MailAttachmentPayload | null> {
  const client = createImapClient(cfg);
  try {
    await client.connect();
    const mailboxPath = await resolveMailboxPath(client, folder);
    if (!mailboxPath) return null;

    const lock = await client.getMailboxLock(mailboxPath);
    try {
      const fetched = await client.fetchOne(
        String(uid),
        {
          uid: true,
          source: true,
        },
        { uid: true }
      );

      if (!fetched || typeof fetched === 'boolean' || !fetched.source) {
        return null;
      }

      const parsed = await simpleParser(fetched.source);
      const attachments = parsed.attachments || [];
      const target = attachments[attachmentIndex];
      if (!target || !Buffer.isBuffer(target.content)) {
        return null;
      }

      const filename = sanitizeAttachmentFilename(target.filename);
      const { mime, previewable } = resolveSafeAttachmentMime(target.contentType, filename);

      return {
        filename,
        contentType: mime,
        previewable,
        content: target.content,
      };
    } finally {
      lock.release();
    }
  } finally {
    try {
      await client.logout();
    } catch {
      client.close();
    }
  }
}

export async function setMailboxMessageSeen(
  cfg: HostingerMailConfig,
  folder: MailFolderKey,
  uid: number,
  seen: boolean
): Promise<boolean> {
  const client = createImapClient(cfg);
  try {
    await client.connect();
    const mailboxPath = await resolveMailboxPath(client, folder);
    if (!mailboxPath) return false;

    const lock = await client.getMailboxLock(mailboxPath);
    try {
      if (seen) {
        await client.messageFlagsAdd(String(uid), ['\\Seen'], { uid: true });
      } else {
        await client.messageFlagsRemove(String(uid), ['\\Seen'], { uid: true });
      }
      return true;
    } finally {
      lock.release();
    }
  } finally {
    try {
      await client.logout();
    } catch {
      client.close();
    }
  }
}

export async function deleteMailboxMessage(
  cfg: HostingerMailConfig,
  folder: MailFolderKey,
  uid: number
): Promise<boolean> {
  const client = createImapClient(cfg);
  try {
    await client.connect();
    const mailboxPath = await resolveMailboxPath(client, folder);
    if (!mailboxPath) return false;

    const trashPath = folder !== 'TRASH' ? await resolveMailboxPath(client, 'TRASH') : null;
    const lock = await client.getMailboxLock(mailboxPath);
    try {
      if (trashPath && trashPath !== mailboxPath) {
        await client.messageMove(String(uid), trashPath, { uid: true });
      } else {
        await client.messageDelete(String(uid), { uid: true });
      }
      return true;
    } finally {
      lock.release();
    }
  } finally {
    try {
      await client.logout();
    } catch {
      client.close();
    }
  }
}

export interface SendMailInput {
  to: string;
  subject: string;
  text: string;
  inReplyTo?: string;
  references?: string[];
  replyTo?: string;
}

export async function sendHostingerEmail(
  cfg: HostingerMailConfig,
  input: SendMailInput
): Promise<{ messageId: string }> {
  const cleanTo = stripHeaderControls(input.to, 254);
  if (!isValidEmailAddress(cleanTo)) {
    throw Object.assign(new Error('Endereço de e-mail de destino inválido.'), { statusCode: 400 });
  }

  const cleanSubject = stripHeaderControls(input.subject, 240);
  if (!cleanSubject) {
    throw Object.assign(new Error('Informe o assunto do e-mail.'), { statusCode: 400 });
  }

  const cleanText = typeof input.text === 'string' ? input.text.replace(/\r\n/g, '\n').trim().slice(0, 30_000) : '';
  if (!cleanText) {
    throw Object.assign(new Error('Escreva a mensagem antes de enviar.'), { statusCode: 400 });
  }

  const cleanReplyTo = input.replyTo ? stripHeaderControls(input.replyTo, 254) : '';
  const cleanInReplyTo = input.inReplyTo ? stripHeaderControls(input.inReplyTo, 255) : undefined;
  const cleanRefs = Array.isArray(input.references)
    ? input.references.map((r) => stripHeaderControls(r, 255)).filter(Boolean).slice(-10)
    : undefined;

  const mailOptions: SendMailOptions = {
    from: `Vagas em Maceió <${cfg.user}>`,
    to: cleanTo,
    subject: cleanSubject,
    text: cleanText,
    ...(cleanReplyTo && isValidEmailAddress(cleanReplyTo) ? { replyTo: cleanReplyTo } : {}),
    ...(cleanInReplyTo ? { inReplyTo: cleanInReplyTo } : {}),
    ...(cleanRefs && cleanRefs.length > 0 ? { references: cleanRefs } : {}),
  };

  // Build exact RFC822 raw message once so we can both send via SMTP and archive in IMAP Sent
  const composer = new MailComposer(mailOptions);
  const rawBuffer: Buffer = await new Promise((resolve, reject) => {
    composer.compile().build((err, message) => {
      if (err) reject(err);
      else resolve(message);
    });
  });

  const transporter = createSmtpTransport(cfg);
  const info = await transporter.sendMail({
    raw: rawBuffer,
    envelope: {
      from: cfg.user,
      to: cleanTo,
    },
  });

  // Best-effort append to IMAP Sent folder so replies show up in "Enviados"
  const client = createImapClient(cfg);
  try {
    await client.connect();
    const sentPath = await resolveMailboxPath(client, 'SENT');
    if (sentPath) {
      await client.append(sentPath, rawBuffer, ['\\Seen']);
    }
  } catch (appendErr) {
    console.warn('Could not append sent mail to IMAP Sent folder:', appendErr);
  } finally {
    try {
      await client.logout();
    } catch {
      client.close();
    }
  }

  return { messageId: info.messageId || '' };
}
