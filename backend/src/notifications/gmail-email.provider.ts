import { createHash } from 'node:crypto';
import nodemailer, { type SendMailOptions } from 'nodemailer';
import type { EmailProvider, SendEmailInput, SendEmailResult } from './email-provider.interface.js';

export type GmailEmailProviderOptions = {
  /** The Gmail (or Google Workspace) address that sends every notification. */
  user: string;
  /** 16-character Google app password, not the account password. */
  appPassword: string;
  /** Display name shown to recipients, e.g. "TNE Portal". */
  fromName: string;
  replyTo?: string;
};

/** The part of a nodemailer transport this provider needs; injectable in tests. */
export type MailTransport = {
  sendMail(message: SendMailOptions): Promise<{ messageId?: string; rejected?: unknown[] }>;
};

/**
 * Sends through Gmail's SMTP server with an app password.
 *
 * Gmail always sends as the authenticated account, so the From address is fixed to `user`;
 * only the display name is configurable. Gmail has no idempotency key: the outbox's dedupe
 * key becomes a stable Message-ID instead, so a rare duplicate after a lost acknowledgement
 * is shown once by mail clients that collapse identical Message-IDs (Gmail included).
 */
export class GmailEmailProvider implements EmailProvider {
  private readonly transport: MailTransport;

  constructor(
    private readonly options: GmailEmailProviderOptions,
    transport?: MailTransport,
  ) {
    this.transport =
      transport ??
      nodemailer.createTransport({
        host: 'smtp.gmail.com',
        port: 465,
        secure: true,
        auth: { user: options.user, pass: options.appPassword },
        connectionTimeout: 10_000,
        greetingTimeout: 10_000,
        socketTimeout: 20_000,
      });
  }

  async send(input: SendEmailInput): Promise<SendEmailResult> {
    const messageId = stableMessageId(input.idempotencyKey, this.options.user);
    const replyTo = this.options.replyTo?.trim();

    let info: Awaited<ReturnType<MailTransport['sendMail']>>;
    try {
      info = await this.transport.sendMail({
        from: { name: this.options.fromName, address: this.options.user },
        to: input.to,
        subject: input.subject,
        html: input.html,
        text: input.text,
        messageId,
        ...(replyTo ? { replyTo } : {}),
      });
    } catch (error) {
      throw new Error(`Gmail SMTP: ${describeError(error)}`);
    }

    if (info.rejected?.length) {
      throw new Error('Gmail SMTP rejected the recipient address');
    }
    return { messageId: info.messageId ?? messageId };
  }
}

function stableMessageId(idempotencyKey: string, sender: string) {
  const hash = createHash('sha256').update(idempotencyKey).digest('hex').slice(0, 40);
  const domain = sender.split('@')[1] ?? 'gmail.com';
  return `<tne-${hash}@${domain}>`;
}

function describeError(error: unknown) {
  if (typeof error !== 'object' || error === null) return String(error).slice(0, 500);
  const { code, responseCode, message } = error as {
    code?: unknown;
    responseCode?: unknown;
    message?: unknown;
  };
  const text = typeof message === 'string' ? message : 'Unknown error';
  if (code === 'EAUTH') {
    return (
      `authentication failed (${text}). Check GMAIL_USER and GMAIL_APP_PASSWORD; ` +
      'it must be an app password, and 2-Step Verification must be on.'
    ).slice(0, 500);
  }
  const parts = [code, responseCode]
    .filter((part): part is string | number => ['string', 'number'].includes(typeof part))
    .join(' ');
  return (parts ? `${parts}: ${text}` : text).slice(0, 500);
}
