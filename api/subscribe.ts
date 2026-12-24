import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  deleteSub,
  getAllSubs,
  getSub,
  normalizeSub,
  saveSub,
  type Subscription,
} from '../lib/vox.js';

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sendJson(res: ServerResponse, status: number, data: unknown): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.end(JSON.stringify(data));
}

function isAuthorized(req: IncomingMessage): boolean {
  const secret = process.env.ADMIN_SECRET ?? process.env.CRON_SECRET;
  if (!secret) return false;
  return req.headers.authorization === `Bearer ${secret}`;
}

export default async function handler(
  req: IncomingMessage,
  res: ServerResponse,
) {
  if (!isAuthorized(req)) {
    sendJson(res, 401, { error: 'Unauthorized' });
    return;
  }

  const url = new URL(req.url ?? '/', 'http://localhost');

  if (req.method === 'GET') {
    const chatId = url.searchParams.get('chatId');
    if (chatId) {
      const sub = await getSub(chatId);
      if (!sub) {
        sendJson(res, 404, { error: 'Not found' });
        return;
      }
      sendJson(res, 200, sub);
      return;
    }
    const subs = await getAllSubs();
    sendJson(res, 200, { count: subs.length, subscriptions: subs });
    return;
  }

  if (req.method === 'POST') {
    const rawBody = await readBody(req);
    const body = JSON.parse(rawBody) as Partial<Subscription> & {
      chatId?: string;
    };
    if (!body.chatId) {
      sendJson(res, 400, { error: 'chatId is required' });
      return;
    }
    const existing = await getSub(String(body.chatId));
    const merged = normalizeSub({
      ...existing,
      ...body,
      chatId: String(body.chatId),
    });
    await saveSub(merged);
    sendJson(res, 200, merged);
    return;
  }

  if (req.method === 'DELETE') {
    const chatId = url.searchParams.get('chatId');
    if (!chatId) {
      sendJson(res, 400, { error: 'chatId is required' });
      return;
    }
    await deleteSub(chatId);
    sendJson(res, 200, { deleted: chatId });
    return;
  }

  sendJson(res, 405, { error: 'Method Not Allowed' });
}
