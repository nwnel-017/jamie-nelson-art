// Expose the isolated preview and fixture API to the runner through fixed ports.
import { createServer, connect } from 'node:net';
for (const port of [3010, 54399]) {
  createServer(client => {
    const upstream = connect(port, 'design-review-app');
    client.on('error', () => upstream.destroy());
    upstream.on('error', () => client.destroy());
    client.pipe(upstream).pipe(client);
  }).listen(port, '0.0.0.0');
}
