import { registerClient } from '#lib/server/realtime.ts';
import type { RequestHandler } from './$types';

export const HEAD: RequestHandler = ({ locals }) => {
  if (!locals.sessionId) {
    return new Response(null, {
      status: 401,
      headers: {
        'Cache-Control': 'no-store',
      },
    });
  }

  return new Response(null, {
    status: 204,
    headers: {
      'Cache-Control': 'no-store',
      'X-Session-Authenticated': '1',
    },
  });
};

export const GET: RequestHandler = ({ locals }) => {
  if (!locals.sessionId) {
    return new Response('Unauthorized', { status: 401 });
  }

  const clientId = crypto.randomUUID();
  let cleanup = () => {};

  const stream = new ReadableStream({
    start(controller) {
      // Send initial comment to establish connection
      controller.enqueue(new TextEncoder().encode(': connected\n\n'));

      const unregister = registerClient(clientId, controller, () => cleanup());

      // Keep connection alive with heartbeats every 30 seconds
      const heartbeatInterval = setInterval(() => {
        try {
          controller.enqueue(new TextEncoder().encode(': heartbeat\n\n'));
        } catch {
          cleanup();
        }
      }, 30000);

      // When the client closes the connection, clean up the registry and timer.
      cleanup = () => {
        clearInterval(heartbeatInterval);
        unregister();
      };
    },
    cancel() {
      cleanup();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    },
  });
};
