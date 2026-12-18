/* Minimal SMTP client — the one mail path that needs no third-party service.
 *
 * Sends from the company's own mailbox (Gmail, Zoho, …) with an app password,
 * so notifications and password links arrive from a real address people
 * already trust. Hand-rolled with node:tls to honour the zero-dependency rule.
 *
 * Port 465 only (implicit TLS): the one port Gmail and Zoho share. A plain
 * socket upgraded with STARTTLS is a different, fiddlier protocol; if a
 * provider only offers 587, configure Resend/Postmark instead.
 */

import tls from 'node:tls';
import { config } from '../config.js';

export async function smtpSend({ from, to, subject, text, html }) {
  const { host, port, user, pass } = config.mail.smtp;

  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (err) => {
      if (settled) return;
      settled = true;
      if (err) reject(err); else resolve();
    };

    const socket = tls.connect({ host, port, servername: host }, () => {});
    socket.setTimeout(15_000);
    socket.once('error', (err) => { socket.destroy(); settle(err); });
    socket.once('timeout', () => { socket.destroy(); settle(new Error('SMTP timed out.')); });

    let buffer = '';
    const pending = [];
    const waiters = [];
    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      let index;
      while ((index = buffer.indexOf('\r\n')) !== -1) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 2);
        const waiter = waiters.shift();
        if (waiter) waiter(line);
        else pending.push(line);
      }
    });

    const readLine = () => new Promise((res) => {
      const line = pending.shift();
      if (line !== undefined) { res(line); return; }
      waiters.push(res);
    });

    (async () => {
      try {
        const expect = async (code) => {
          let line;
          do {
            line = await readLine();
            const got = Number.parseInt(line.slice(0, 3), 10);
            if (Number.isNaN(got) || Math.floor(got / 100) !== Math.floor(code / 100)) {
              throw new Error(`SMTP refused the conversation (expected ${code}): ${line}`);
            }
          } while (/^\d{3}-/.test(line));
          return line;
        };
        const send = (data) => socket.write(`${data}\r\n`);

        await expect(220);                                   // greeting
        send('EHLO trek');
        await expect(250);

        send('AUTH LOGIN');
        await expect(334);
        send(Buffer.from(user, 'utf8').toString('base64'));
        await expect(334);
        send(Buffer.from(pass, 'utf8').toString('base64'));
        await expect(235);

        send(`MAIL FROM:<${user}>`);
        await expect(250);
        for (const address of [to].flat()) {
          send(`RCPT TO:<${address}>`);
          await expect(250);
        }

        send('DATA');
        await expect(354);

        const boundary = `----trek-${Date.now().toString(36)}`;
        const b64 = (s) => Buffer.from(s, 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n');
        /* RFC 2047: a non-ASCII subject must be encoded, not sent raw. */
        const safeSubject = /^[\x20-\x7E]*$/.test(subject)
          ? subject
          : `=?utf-8?B?${Buffer.from(subject, 'utf8').toString('base64')}?=`;

        send([
          `From: ${from}`,
          `To: ${[to].flat().join(', ')}`,
          `Subject: ${safeSubject}`,
          'MIME-Version: 1.0',
          `Date: ${new Date().toUTCString()}`,
          `Message-ID: <${Date.now()}.${Math.random().toString(36).slice(2)}@trek.local>`,
          `Content-Type: multipart/alternative; boundary="${boundary}"`,
          '',
          `--${boundary}`,
          'Content-Type: text/plain; charset=utf-8',
          'Content-Transfer-Encoding: base64',
          '',
          b64(text),
          `--${boundary}`,
          'Content-Type: text/html; charset=utf-8',
          'Content-Transfer-Encoding: base64',
          '',
          b64(html),
          `--${boundary}--`,
          '.',
        ].join('\r\n'));

        await expect(250);
        send('QUIT');
        socket.end();
        settle();
      } catch (err) {
        socket.destroy();
        settle(err);
      }
    })();
  });
}
