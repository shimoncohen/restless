// restless:begin GET /uuid
function newId(ctx) {
  const res = ctx.get('/uuid', { tags: { name: 'GET /uuid' } });
  const ok = ctx.check(res, { 'GET /uuid has a uuid': (r) => r.status === 200 && r.json('uuid') !== undefined });
  return ok ? res.json('uuid') : undefined;
}
// restless:end GET /uuid

// restless:begin GET /anything/{id}
function echo(ctx, id) {
  const res = ctx.get(`/anything/${id}`, { tags: { name: 'GET /anything/{id}' } });
  ctx.check(res, { 'GET /anything/{id} echoes the id': (r) => r.status === 200 && String(r.json('url')).endsWith(id) });
}
// restless:end GET /anything/{id}

// restless:begin flow
export function iterate(ctx) {
  const id = newId(ctx);
  if (id === undefined) return;
  echo(ctx, id);
}
// restless:end flow
