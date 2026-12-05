import type { SendMailOptions } from 'nodemailer';
import { GmailEmailProvider, type MailTransport } from './gmail-email.provider.js';

const options = {
  user: 'tneportal@gmail.com',
  appPassword: 'abcdefghijklmnop',
  fromName: 'TNE Portal',
};

const input = {
  to: 'student@hcmut.edu.vn',
  subject: 'Booking approved',
  html: '<p>Approved</p>',
  text: 'Approved',
  idempotencyKey: 'booking-approved:booking-1:user-1',
};

function transport(result: Awaited<ReturnType<MailTransport['sendMail']>> | Error) {
  const sent: SendMailOptions[] = [];
  const fake: MailTransport = {
    sendMail: (message) => {
      sent.push(message);
      return result instanceof Error ? Promise.reject(result) : Promise.resolve(result);
    },
  };
  return { fake, sent };
}

describe('GmailEmailProvider', () => {
  it('sends as the Gmail account with the display name, reply-to and both bodies', async () => {
    const { fake, sent } = transport({ messageId: '<server-id@gmail.com>' });
    const provider = new GmailEmailProvider({ ...options, replyTo: 'office@hcmut.edu.vn' }, fake);

    await expect(provider.send(input)).resolves.toEqual({ messageId: '<server-id@gmail.com>' });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      from: { name: 'TNE Portal', address: 'tneportal@gmail.com' },
      to: 'student@hcmut.edu.vn',
      subject: 'Booking approved',
      html: '<p>Approved</p>',
      text: 'Approved',
      replyTo: 'office@hcmut.edu.vn',
    });
  });

  it('derives the same Message-ID from the same dedupe key, and a different one otherwise', async () => {
    const { fake, sent } = transport({});
    const provider = new GmailEmailProvider(options, fake);

    const first = await provider.send(input);
    await provider.send(input);
    await provider.send({ ...input, idempotencyKey: 'booking-approved:booking-2:user-1' });

    expect(sent[0].messageId).toMatch(/^<tne-[a-f\d]{40}@gmail\.com>$/);
    expect(sent[1].messageId).toBe(sent[0].messageId);
    expect(sent[2].messageId).not.toBe(sent[0].messageId);
    expect(first.messageId).toBe(sent[0].messageId);
    expect(sent[0]).not.toHaveProperty('replyTo');
  });

  it('explains authentication failures without exposing the password', async () => {
    const error = Object.assign(
      new Error('Invalid login: 535-5.7.8 Username and Password not accepted'),
      {
        code: 'EAUTH',
        responseCode: 535,
      },
    );
    const provider = new GmailEmailProvider(options, transport(error).fake);

    const failure = provider.send(input);
    await expect(failure).rejects.toThrow(/authentication failed.*GMAIL_APP_PASSWORD/);
    await expect(failure).rejects.not.toThrow(options.appPassword);
  });

  it('reports connection errors with their code and fails when the recipient is rejected', async () => {
    const timeout = Object.assign(new Error('Connection timeout'), { code: 'ETIMEDOUT' });
    await expect(
      new GmailEmailProvider(options, transport(timeout).fake).send(input),
    ).rejects.toThrow('Gmail SMTP: ETIMEDOUT: Connection timeout');

    const rejected = transport({ messageId: '<x@gmail.com>', rejected: [input.to] });
    await expect(new GmailEmailProvider(options, rejected.fake).send(input)).rejects.toThrow(
      'rejected the recipient',
    );
  });
});
