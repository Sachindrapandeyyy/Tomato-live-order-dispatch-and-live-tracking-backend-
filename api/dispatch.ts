import { dispatchScheduled } from '../src/dispatch/scheduled.js';
import { publish, queue, runtime } from '../src/hosting/vercel.js';

export default queue.handleNodeCallback<{ orderId: string }>(
  async ({ orderId }, { messageId }) => {
    const { settings, pool, ensureDatabase } = runtime();
    await ensureDatabase();
    await dispatchScheduled(pool, settings, orderId, messageId, publish);
  },
  {
    visibilityTimeoutSeconds: 45,
    retry: (_error, metadata) => ({
      afterSeconds: Math.min(60, 2 ** Math.min(6, metadata.deliveryCount)),
    }),
  },
);
