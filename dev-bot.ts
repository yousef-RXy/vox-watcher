import readline from 'node:readline';
import { runCheckCycle } from './api/check-vox.js';
import { handleTelegramUpdate } from './api/telegram.js';
import { callTelegramApi } from './lib/vox.js';

type GetUpdatesResponse = {
  ok: boolean;
  result: Array<{
    update_id: number;
    message?: {
      chat: { id: number };
      text?: string;
    };
    callback_query?: {
      id: string;
      data?: string;
      message?: {
        chat: { id: number };
        message_id: number;
      };
    };
  }>;
};

async function startPolling(): Promise<void> {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    throw new Error('TELEGRAM_BOT_TOKEN is missing in .env');
  }

  await callTelegramApi('deleteWebhook', { drop_pending_updates: false });
  console.log(
    'Bot polling started. Type "check" in terminal to run a manual check cycle.',
  );

  let offset = 0;

  while (true) {
    try {
      const data = (await callTelegramApi('getUpdates', {
        offset,
        timeout: 25,
        allowed_updates: ['message', 'callback_query'],
      })) as GetUpdatesResponse;

      for (const update of data.result ?? []) {
        offset = update.update_id + 1;
        try {
          await handleTelegramUpdate(update);
        } catch (err) {
          console.error('Update error:', err);
        }
      }
    } catch (err) {
      console.error('Polling error:', err);
      await new Promise(resolve => setTimeout(resolve, 3000));
    }
  }
}

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

rl.on('line', async line => {
  const cmd = line.trim().toLowerCase();
  if (cmd === 'check') {
    console.log('Running check cycle...');
    try {
      const result = await runCheckCycle();
      console.log('Check complete:', result);
    } catch (err) {
      console.error('Check error:', err);
    }
  }
});

void startPolling();
