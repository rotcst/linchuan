import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createLanServer, Message } from '../server/app.js';

async function fixture(maxFileBytes = 4096, maxStorageBytes?: number) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'linchuan-transfer-'));
  const lan = createLanServer({
    port: 0,
    host: '127.0.0.1',
    dataDir: dir,
    joinCode: '123456',
    maxFileBytes,
    maxStorageBytes,
  });
  await lan.start();
  const base = `http://127.0.0.1:${lan.getPort()}`;
  const join = async (id: string) =>
    (await (
      await fetch(`${base}/api/join`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          code: '123456',
          deviceId: id,
          name: id,
          type: 'computer',
        }),
      })
    ).json()) as { token: string; device: { id: string } };
  return {
    base,
    lan,
    join,
    close: async () => {
      await lan.close();
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}
const create = (
  base: string,
  token: string,
  to: string,
  size: number,
  clientId?: string,
) =>
  fetch(`${base}/api/transfers`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      name: 'x.bin',
      size,
      mime: 'application/octet-stream',
      to,
      clientId,
    }),
  });

test('分块 10MB 跨 8MB chunk 下载 hash 一致', async (t) => {
  const x = await fixture(20 * 1024 * 1024);
  t.after(x.close);
  const a = await x.join('a');
  const b = await x.join('b');
  const data = crypto.randomBytes(10 * 1024 * 1024);
  const start = (await (
    await create(x.base, a.token, b.device.id, data.length, 'large')
  ).json()) as { id: string; chunkBytes: number };
  let offset = 0;
  while (offset < data.length) {
    const end = Math.min(data.length, offset + start.chunkBytes);
    const r = (await (
      await fetch(`${x.base}/api/transfers/${start.id}?offset=${offset}`, {
        method: 'PUT',
        headers: {
          authorization: `Bearer ${a.token}`,
          'content-length': String(end - offset),
        },
        body: data.subarray(offset, end),
      })
    ).json()) as { offset: number };
    offset = r.offset;
  }
  const m = (await (
    await fetch(`${x.base}/api/transfers/${start.id}/complete`, {
      method: 'POST',
      headers: { authorization: `Bearer ${a.token}` },
    })
  ).json()) as Message;
  const got = Buffer.from(
    await (
      await fetch(`${x.base}/api/files/${m.file!.id}`, {
        headers: { authorization: `Bearer ${b.token}` },
      })
    ).arrayBuffer(),
  );
  assert.equal(got.length, data.length);
  assert.equal(
    crypto.createHash('sha256').update(got).digest('hex'),
    crypto.createHash('sha256').update(data).digest('hex'),
  );
});

test('同一会话并发创建分块任务只有一个成功', async (t) => {
  const x = await fixture(4096);
  t.after(x.close);
  const a = await x.join('same-owner');
  const [first, second] = await Promise.all([
    create(x.base, a.token, 'all', 1024, 'concurrent-a'),
    create(x.base, a.token, 'all', 1024, 'concurrent-b'),
  ]);
  assert.deepEqual(
    [first.status, second.status].sort((left, right) => left - right),
    [201, 429],
  );
});
test('offset、未完成 complete、chunk 超限返回错误', async (t) => {
  const x = await fixture();
  t.after(x.close);
  const a = await x.join('a');
  const b = await x.join('b');
  const s = (await (await create(x.base, a.token, b.device.id, 4)).json()) as {
    id: string;
  };
  assert.equal(
    (
      await fetch(`${x.base}/api/transfers/${s.id}?offset=1`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${a.token}` },
        body: 'a',
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await fetch(`${x.base}/api/transfers/${s.id}/complete`, {
        method: 'POST',
        headers: { authorization: `Bearer ${a.token}` },
      })
    ).status,
    409,
  );
  assert.equal(
    (
      await fetch(`${x.base}/api/transfers/${s.id}?offset=0`, {
        method: 'PUT',
        headers: { authorization: `Bearer ${a.token}` },
        body: '12345',
      })
    ).status,
    413,
  );
});
test('他人不能操作分块任务，取消清理任务', async (t) => {
  const x = await fixture();
  t.after(x.close);
  const a = await x.join('a');
  const b = await x.join('b');
  const s = (await (await create(x.base, a.token, b.device.id, 3)).json()) as {
    id: string;
  };
  for (const method of ['GET', 'PUT', 'DELETE'] as const)
    assert.equal(
      (
        await fetch(`${x.base}/api/transfers/${s.id}`, {
          method,
          headers: { authorization: `Bearer ${b.token}` },
          body: method === 'PUT' ? 'x' : undefined,
        })
      ).status,
      404,
    );
  assert.equal(
    (
      await fetch(`${x.base}/api/transfers/${s.id}`, {
        method: 'DELETE',
        headers: { authorization: `Bearer ${a.token}` },
      })
    ).status,
    204,
  );
});
test('同设备并发返回 429，clientId 改目标返回 409', async (t) => {
  const x = await fixture();
  t.after(x.close);
  const a = await x.join('a');
  const b = await x.join('b');
  const c = await x.join('c');
  const first = (await (
    await create(x.base, a.token, b.device.id, 1, 'busy')
  ).json()) as { id: string };
  assert.equal(
    (await create(x.base, a.token, c.device.id, 1, 'other')).status,
    429,
  );
  await fetch(`${x.base}/api/transfers/${first.id}`, {
    method: 'DELETE',
    headers: { authorization: `Bearer ${a.token}` },
  });
  const second = (await (
    await create(x.base, a.token, b.device.id, 0, 'same')
  ).json()) as { id: string };
  assert.equal(
    (
      await fetch(`${x.base}/api/transfers/${second.id}/complete`, {
        method: 'POST',
        headers: { authorization: `Bearer ${a.token}` },
      })
    ).status,
    201,
  );
  assert.equal(
    (await create(x.base, a.token, c.device.id, 0, 'same')).status,
    409,
  );
});
test('总存储预算耗尽与空文件 complete', async (t) => {
  const x = await fixture(4096, 3);
  t.after(x.close);
  const a = await x.join('a');
  const b = await x.join('b');
  const empty = (await (
    await create(x.base, a.token, b.device.id, 0)
  ).json()) as { id: string };
  assert.equal(
    (
      await fetch(`${x.base}/api/transfers/${empty.id}/complete`, {
        method: 'POST',
        headers: { authorization: `Bearer ${a.token}` },
      })
    ).status,
    201,
  );
  assert.equal((await create(x.base, a.token, b.device.id, 4)).status, 413);
});

test('文件下载支持 Range 断点续传、If-Range、HEAD 与 416 处理', async (t) => {
  const x = await fixture(4 * 1024 * 1024);
  t.after(x.close);
  const a = await x.join('sender');
  const b = await x.join('recipient');
  const third = await x.join('third');
  const data = crypto.randomBytes(1024 * 1024 + 321);
  const start = (await (
    await create(x.base, a.token, b.device.id, data.length, 'range-file')
  ).json()) as { id: string; chunkBytes: number };
  const putRes = await fetch(`${x.base}/api/transfers/${start.id}?offset=0`, {
    method: 'PUT',
    headers: {
      authorization: `Bearer ${a.token}`,
      'content-length': String(data.length),
    },
    body: data,
  });
  assert.equal(putRes.status, 200);
  const msg = (await (
    await fetch(`${x.base}/api/transfers/${start.id}/complete`, {
      method: 'POST',
      headers: { authorization: `Bearer ${a.token}` },
    })
  ).json()) as Message;
  const fileUrl = `${x.base}/api/files/${msg.file!.id}`;
  const authHeader = { authorization: `Bearer ${b.token}` };

  // Full GET headers
  const full = await fetch(fileUrl, { headers: authHeader });
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.equal(full.headers.get('cache-control'), 'private, no-transform');
  const etag = full.headers.get('etag');
  const lastModified = full.headers.get('last-modified');
  assert.ok(etag && etag.startsWith('"') && !etag.startsWith('W/'));
  assert.ok(lastModified);
  assert.equal(Buffer.from(await full.arrayBuffer()).equals(data), true);

  // HEAD full & HEAD with Range
  const headFull = await fetch(fileUrl, {
    method: 'HEAD',
    headers: authHeader,
  });
  assert.equal(headFull.status, 200);
  assert.equal(headFull.headers.get('content-length'), String(data.length));
  assert.equal((await headFull.arrayBuffer()).byteLength, 0);

  const headPartial = await fetch(fileUrl, {
    method: 'HEAD',
    headers: { ...authHeader, range: 'bytes=100-199' },
  });
  assert.equal(headPartial.status, 206);
  assert.equal(
    headPartial.headers.get('content-range'),
    `bytes 100-199/${data.length}`,
  );
  assert.equal(headPartial.headers.get('content-length'), '100');
  assert.equal((await headPartial.arrayBuffer()).byteLength, 0);

  // Multi-segment Range download + clamped end
  const s1End = 300000;
  const s2End = 700000;
  const p1 = await fetch(fileUrl, {
    headers: { ...authHeader, range: `bytes=0-${s1End}` },
  });
  assert.equal(p1.status, 206);
  assert.equal(
    p1.headers.get('content-range'),
    `bytes 0-${s1End}/${data.length}`,
  );
  const p2 = await fetch(fileUrl, {
    headers: { ...authHeader, range: `bytes=${s1End + 1}-${s2End}` },
  });
  assert.equal(p2.status, 206);
  const p3 = await fetch(fileUrl, {
    headers: { ...authHeader, range: `bytes=${s2End + 1}-99999999` },
  });
  assert.equal(p3.status, 206);
  assert.equal(
    p3.headers.get('content-range'),
    `bytes ${s2End + 1}-${data.length - 1}/${data.length}`,
  );
  const reassembled = Buffer.concat([
    Buffer.from(await p1.arrayBuffer()),
    Buffer.from(await p2.arrayBuffer()),
    Buffer.from(await p3.arrayBuffer()),
  ]);
  assert.equal(
    crypto.createHash('sha256').update(reassembled).digest('hex'),
    crypto.createHash('sha256').update(data).digest('hex'),
  );

  // Suffix range
  const suffix = await fetch(fileUrl, {
    headers: { ...authHeader, range: 'bytes=-512' },
  });
  assert.equal(suffix.status, 206);
  assert.equal(
    suffix.headers.get('content-range'),
    `bytes ${data.length - 512}-${data.length - 1}/${data.length}`,
  );
  assert.equal(
    Buffer.from(await suffix.arrayBuffer()).equals(
      data.subarray(data.length - 512),
    ),
    true,
  );

  // If-Range matching and mismatching
  const ifEtagMatch = await fetch(fileUrl, {
    headers: { ...authHeader, range: 'bytes=10-29', 'if-range': etag },
  });
  assert.equal(ifEtagMatch.status, 206);
  assert.equal((await ifEtagMatch.arrayBuffer()).byteLength, 20);

  const ifDateMatch = await fetch(fileUrl, {
    headers: { ...authHeader, range: 'bytes=10-29', 'if-range': lastModified },
  });
  assert.equal(ifDateMatch.status, 206);
  assert.equal((await ifDateMatch.arrayBuffer()).byteLength, 20);

  const ifEtagMiss = await fetch(fileUrl, {
    headers: {
      ...authHeader,
      range: 'bytes=10-29',
      'if-range': '"wrong-etag"',
    },
  });
  assert.equal(ifEtagMiss.status, 200);
  assert.equal((await ifEtagMiss.arrayBuffer()).byteLength, data.length);

  const ifWeakEtag = await fetch(fileUrl, {
    headers: { ...authHeader, range: 'bytes=10-29', 'if-range': `W/${etag}` },
  });
  assert.equal(ifWeakEtag.status, 200);
  assert.equal((await ifWeakEtag.arrayBuffer()).byteLength, data.length);

  // Unsatisfiable -> 416
  for (const badRange of [`bytes=${data.length}-`, 'bytes=-0']) {
    const r416 = await fetch(fileUrl, {
      headers: { ...authHeader, range: badRange },
    });
    assert.equal(r416.status, 416);
    assert.equal(r416.headers.get('content-range'), `bytes */${data.length}`);
  }

  // Malformed / multi-range -> 200 full body
  for (const ignoredRange of [
    'bytes=0-10, 20-30',
    'bytes=20-10',
    'items=0-5',
  ]) {
    const r200 = await fetch(fileUrl, {
      headers: { ...authHeader, range: ignoredRange },
    });
    assert.equal(r200.status, 200);
    assert.equal((await r200.arrayBuffer()).byteLength, data.length);
  }

  // Empty 0-byte file with Range -> 416
  const emptyStart = (await (
    await create(x.base, a.token, b.device.id, 0, 'empty-range')
  ).json()) as { id: string };
  const emptyMsg = (await (
    await fetch(`${x.base}/api/transfers/${emptyStart.id}/complete`, {
      method: 'POST',
      headers: { authorization: `Bearer ${a.token}` },
    })
  ).json()) as Message;
  const emptyUrl = `${x.base}/api/files/${emptyMsg.file!.id}`;
  const emptyFull = await fetch(emptyUrl, { headers: authHeader });
  assert.equal(emptyFull.status, 200);
  assert.equal((await emptyFull.arrayBuffer()).byteLength, 0);
  const empty416 = await fetch(emptyUrl, {
    headers: { ...authHeader, range: 'bytes=0-0' },
  });
  assert.equal(empty416.status, 416);
  assert.equal(empty416.headers.get('content-range'), 'bytes */0');

  // Auth & ACL on HEAD and Range
  assert.equal((await fetch(fileUrl, { method: 'HEAD' })).status, 401);
  assert.equal(
    (await fetch(fileUrl, { headers: { range: 'bytes=0-10' } })).status,
    401,
  );
  assert.equal(
    (
      await fetch(fileUrl, {
        method: 'HEAD',
        headers: { authorization: `Bearer ${third.token}` },
      })
    ).status,
    404,
  );
  assert.equal(
    (
      await fetch(fileUrl, {
        headers: {
          authorization: `Bearer ${third.token}`,
          range: 'bytes=0-10',
        },
      })
    ).status,
    404,
  );
});
