// The marker lets the e2e see that every pod got pod 0's setup data and that teardown ran once.
export function setup(ctx) {
  return { marker: `restless-${ctx.runId}` };
}

export function iterate(ctx, data) {
  ctx.check(data, { 'setup data has the run marker': (d) => d?.marker === `restless-${ctx.runId}` });
  const pick = Math.random();
  if (pick < 0.7) {
    const res = ctx.get('/get', { tags: { name: 'GET /get' } });
    ctx.check(res, { 'GET /get is 200': (r) => r.status === 200 });
  } else if (pick < 0.9) {
    const res = ctx.get('/uuid', { tags: { name: 'GET /uuid' } });
    ctx.check(res, { 'GET /uuid has a uuid': (r) => r.status === 200 && r.json('uuid') !== undefined });
  } else {
    const res = ctx.send('POST', '/anything', JSON.stringify({ runId: ctx.runId }), {
      headers: { 'Content-Type': 'application/json' },
      tags: { name: 'POST /anything' },
    });
    ctx.check(res, { 'POST /anything echoes the run id': (r) => r.status === 200 && r.json('json.runId') === ctx.runId });
  }
}

// httpbin stores nothing, so the request only shows in the logs and metrics that teardown ran.
export function teardown(ctx, data) {
  const res = ctx.send('POST', '/anything', JSON.stringify({ teardown: data.marker }), {
    headers: { 'Content-Type': 'application/json' },
    tags: { name: 'POST /anything teardown' },
  });
  if (res.status !== 200 || res.json('json.teardown') !== data.marker) throw new Error(`teardown request answered ${res.status}`);
}
