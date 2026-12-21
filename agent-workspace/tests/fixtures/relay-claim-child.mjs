import { RelayInbox } from '../../src/relay-inbox.ts';

const [dbPath, eventId, generation] = process.argv.slice(2);
const inbox = new RelayInbox(dbPath);
process.send?.({ ready: true });
process.once('message', () => {
  let result;
  try {
    const claim = inbox.claim(eventId, { generation, sessionId: generation, pid: process.pid });
    result = { claimed: Boolean(claim), generation };
  } catch (error) {
    result = { error: String(error), generation };
  } finally {
    inbox.close();
  }
  process.send?.(result);
});
