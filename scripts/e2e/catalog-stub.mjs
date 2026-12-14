// The e2e's zones API and deliveries service in one: a single zone covering 0..10 degrees, a price only inside it.
import { createServer } from 'node:http';

const zone = {
  id: 'z1',
  name: 'stub-zone',
  service: 'standard',
  area: JSON.stringify({ type: 'Polygon', coordinates: [[[0, 0], [10, 0], [10, 10], [0, 10], [0, 0]]] }),
};
const zones = { data: { zones: zone } };
const inZone = (p) => p.longitude >= 0 && p.longitude <= 10 && p.latitude >= 0 && p.latitude <= 10;

const json = (res, status, body) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));

createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    const { pathname, searchParams } = new URL(req.url, 'http://stub');
    if (pathname === '/liveness') return json(res, 200, {});
    if (req.method === 'GET' && pathname === '/zones') {
      console.log(`zones ${searchParams}`);
      return json(res, 200, zones);
    }
    if (req.method === 'POST' && pathname === '/quotes') {
      return json(res, 200, { quotes: JSON.parse(body).stops.map((p) => ({ ...p, price: inZone(p) ? 4.5 : null })) });
    }
    return json(res, 404, {});
  });
}).listen(8080);
