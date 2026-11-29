import { fixture, advance, approve } from './helpers.js';
import { createWeb } from '../src/web.js';
const f = await fixture();
f.config.value.server.config_write_token_env = 'FACTORY_UI_TEST_TOKEN';
process.env.FACTORY_UI_TEST_TOKEN = 'ui-test-config-token-'.repeat(3);
const task = await f.service.start('web#1');
await advance(f, task.id, 'awaiting_design_approval');
const app = await createWeb(f.service);
app.post('/test/advance', async () => {
  const current = f.store.task(task.id);
  if (current.state === 'awaiting_design_approval') {
    await approve(f, current);
    return advance(f, task.id, 'awaiting_implementation_approval');
  }
  return advance(f, task.id, 'completed');
});
await app.listen({ host: '127.0.0.1', port: 3099 });
let stopping = false;
const stop = async () => {
  if (stopping) return;
  stopping = true;
  await app.close();
  await f.close();
};
process.once('SIGINT', () => void stop());
process.once('SIGTERM', () => void stop());
