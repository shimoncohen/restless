export function iterate(ctx) {
  if (Math.random() < 0.8) {
    const res = ctx.get('/get', { tags: { name: 'GET /get' } });
    ctx.check(res, { 'GET /get is 200': (r) => r.status === 200 });
  } else {
    const res = ctx.get('/uuid', { tags: { name: 'GET /uuid' } });
    ctx.check(res, { 'GET /uuid has a uuid': (r) => r.status === 200 && r.json('uuid') !== undefined });
  }
}
