type Fetched = { text: string } | { reason: string };

const causeOf = (err: unknown): string => {
  const { cause } = err as { cause?: { code?: string; message?: string } };
  return cause?.code ?? cause?.message ?? (err as Error).message;
};

/** GETs a spec with a timeout and a size cap. A redirect is refused, so it cannot lead past the host check. */
async function fetchSpecText(url: string, timeoutMs: number, maxBytes: number): Promise<Fetched> {
  const signal = AbortSignal.timeout(timeoutMs);
  try {
    const response = await fetch(url, { signal, redirect: 'error', headers: { accept: 'application/json, application/yaml;q=0.9' } });
    if (!response.ok) {
      await response.body?.cancel();
      return { reason: `${url} answered ${response.status}` };
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const chunk of (response.body ?? []) as AsyncIterable<Uint8Array>) {
      size += chunk.byteLength;
      if (size > maxBytes) return { reason: `${url}: the spec is over ${maxBytes} bytes` };
      chunks.push(chunk);
    }
    return { text: Buffer.concat(chunks).toString('utf8') };
  } catch (err) {
    return { reason: `${url}: ${signal.aborted ? `no answer within ${timeoutMs} ms` : causeOf(err)}` };
  }
}

export { fetchSpecText };
