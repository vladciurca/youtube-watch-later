function memory() {
  if (!globalThis.__wlBlob) globalThis.__wlBlob = { store: {}, puts: [] };
  return globalThis.__wlBlob;
}

export async function get(pathname) {
  const slot = memory();
  if (!slot.gets) slot.gets = [];
  slot.gets.push(pathname);
  const raw = slot.store[pathname];
  if (raw == null) return null;
  return { statusCode: 200, stream: new Blob([raw]).stream() };
}

export async function put(pathname, body) {
  let text;
  if (typeof body === "string") text = body;
  else if (body instanceof Uint8Array) text = new TextDecoder().decode(body);
  else text = await new Response(body).text();
  const slot = memory();
  slot.store[pathname] = text;
  slot.puts.push(pathname);
  return { pathname, url: `https://example.invalid/${pathname}` };
}

export async function list(options) {
  const slot = memory();
  if (!slot.lists) slot.lists = [];
  slot.lists.push(options || {});
  return {
    blobs: Object.keys(slot.store).map((pathname) => ({ pathname })),
  };
}
