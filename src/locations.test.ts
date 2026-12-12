/**
 * 起動時に設定した場所（S1000D_CSDB_DIR・S1000D_INPUT_DIRS）と、誤りの文にファイルの中身を入れないことを確かめる。
 * 一時フォルダーに CSDB（C）・入力の置き場所（A）・外（OUT）を作り、環境変数を切り替えてツールを呼ぶ。
 */
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';

const readFileSyncUtf8 = (p: string) => readFileSync(p, 'utf8');
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { buildServer } from './server.js';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '..', 'tests', 'fixtures');

let client: Client;
let root: string;
let A: string;
let C: string;
let OUT: string;

async function call(name: string, args: Record<string, unknown>) {
  const res = await client.callTool({ name, arguments: args });
  const text =
    (res.content as { type: string; text: string }[]).find((c) => c.type === 'text')?.text ?? '{}';
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text);
  } catch {
    data = { error: text };
  }
  return { isError: res.isError === true, text, data: data as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

const SECRET = 'PROBE_SECRET_7f3a';

beforeAll(async () => {
  delete process.env.S1000D_SPEC_DIR;
  delete process.env.S1000D_CSDB_DIR;
  delete process.env.S1000D_INPUT_DIRS;
  delete process.env.S1000D_ALLOWED_DIRS;
  process.env.S1000D_CONFIG = join(tmpdir(), 's1000d-no-config.json');
  root = realpathSync(mkdtempSync(join(tmpdir(), 's1000d-locations-')));
  A = mkdtempSync(join(root, 'a-'));
  C = mkdtempSync(join(root, 'csdb-'));
  OUT = mkdtempSync(join(root, 'out-'));
  writeFileSync(join(OUT, 'secret.txt'), `${SECRET}=value <x attr\n& ${SECRET}_TAIL\n`);
  const server = buildServer();
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await server.connect(st);
  client = new Client({ name: 'locations-test', version: '0.0.0' });
  await client.connect(ct);
});
afterEach(() => {
  delete process.env.S1000D_CSDB_DIR;
  delete process.env.S1000D_INPUT_DIRS;
  delete process.env.S1000D_ALLOWED_DIRS;
});
afterAll(async () => {
  await client.close();
  rmSync(root, { recursive: true, force: true });
});

/** CSDB を C、入力の置き場所を A にする */
const configure = () => {
  process.env.S1000D_CSDB_DIR = C;
  process.env.S1000D_INPUT_DIRS = A;
};

/** 場所の検査で断った応答の形 */
function expectRefused(
  r: Awaited<ReturnType<typeof call>>,
  code: string,
  argument: string,
  given?: string,
) {
  expect(r.isError).toBe(false);
  expect(r.data.error.code).toBe(code);
  expect(r.data.error.path).toBe(`/${argument}`);
  if (given !== undefined) expect(r.data.error.detail).toContain(given);
  expect(r.text).not.toContain(SECRET);
}

/** fixtures の DM を、指定したフォルダーに写す */
const copyDm = (name: string, dir: string, from = join(fixtures, name)) => {
  const p = join(dir, name);
  copyFileSync(from, p);
  return p;
};

const DM = 'DMC-KENBAIKI-A-10-20-00-00A-040A-D_002-01_JA-JP.XML';

describe('起動時に設定した場所（reader）', () => {
  it('何も設定しないときは、path を伴う呼び出しを locations-not-set で断る', async () => {
    const p = copyDm(DM, OUT);
    expectRefused(await call('read_data_module', { path: p }), 'locations-not-set', 'path');
  });

  it('何も設定しないときも、xml だけの呼び出しは動く', async () => {
    const r = await call('read_data_module', {
      xml: readFileSyncUtf8(join(fixtures, DM)),
      outlineDepth: 0,
    });
    expect(r.data.error).toBeUndefined();
  });

  it('外の path・まだ無い path は、有無を確かめずに断る', async () => {
    configure();
    const p = copyDm(DM, OUT);
    expectRefused(await call('read_data_module', { path: p }), 'outside-locations', 'path', p);
    const missing = join(OUT, 'nope.xml');
    const r = await call('read_data_module', { path: missing });
    expectRefused(r, 'outside-locations', 'path', missing);
    expect(r.text).not.toMatch(/not found/i);
  });

  it('入力の置き場所と CSDB の中の path は読む。相対パスは置き場所を基準に解く', async () => {
    configure();
    const p = copyDm(DM, A);
    const r = await call('read_data_module', { path: p, outlineDepth: 0 });
    expect(r.data.error).toBeUndefined();
    mkdirSync(join(A, 'dm'), { recursive: true });
    const q = copyDm(DM, join(A, 'dm'));
    const r2 = await call('read_data_module', { path: `dm/${DM}`, outlineDepth: 0 });
    expect(r2.data.error).toBeUndefined();
    expect(r2.data.target.path).toBe(q);
  });

  it('相対パスが 2 か所で見つかれば ambiguous-path', async () => {
    configure();
    copyDm(DM, A);
    copyDm(DM, C);
    const r = await call('read_data_module', { path: DM });
    expectRefused(r, 'ambiguous-path', 'path');
    expect(r.data.error.candidates).toHaveLength(2);
  });

  it('廃止した csdbDirs は argument-removed、外の fromPath は outside-locations', async () => {
    configure();
    expectRefused(
      await call('list_data_modules', { csdbDirs: [A] }),
      'argument-removed',
      'csdbDirs',
    );
    const p = copyDm(DM, OUT);
    expectRefused(
      await call('resolve_reference', { fromPath: p, icn: 'ICN-K0001-00001-001-01' }),
      'outside-locations',
      'fromPath',
      p,
    );
  });

  it('instructions は、未設定なら IMPORTANT — NOT CONFIGURED で始まる', async () => {
    expect(client.getInstructions()).toMatch(/^IMPORTANT — NOT CONFIGURED/);
  });
});

describe('XML でないファイルの中身を応答に入れない', () => {
  it('read_data_module・describe_applicability', async () => {
    process.env.S1000D_INPUT_DIRS = OUT;
    const p = join(OUT, 'secret.txt');
    for (const name of ['read_data_module', 'describe_applicability', 'read_icn_metadata']) {
      const r = await call(name, { path: p });
      expect(r.text).not.toContain(SECRET);
    }
  });
});

describe('list_inputs（0.27.0）', () => {
  it('入力の置き場所のファイルを、渡せる値（argument）付きで返し、外と CSDB は返さない', async () => {
    configure();
    mkdirSync(join(A, 'dm'), { recursive: true });
    writeFileSync(join(A, 'dm', 'listed.xml'), '<a/>');
    writeFileSync(join(C, 'DMC-IN-CSDB.XML'), '<a/>');
    const r = await call('list_inputs', { extensions: ['.xml'] });
    expect(r.isError).toBe(false);
    expect(r.data.inputDirs).toEqual([A]);
    const f = r.data.files.find((x: { path: string }) => x.path === 'dm/listed.xml');
    expect(f).toMatchObject({ inputDir: 0, argument: 'dm/listed.xml' });
    expect(r.text).not.toContain('DMC-IN-CSDB');
    expect(r.text).not.toContain(OUT);
    expect(r.text).not.toContain(SECRET);
    // 返した argument は、そのまま read_data_module の path に渡せる（形が違うので input-error までは進む）
    const read = await call('read_data_module', { path: f.argument });
    expect(read.data.error?.code).not.toBe('outside-locations');
    expect(read.data.error?.code).not.toBe('file-not-found');
  });

  it('under で外へ出ようとすると outside-locations（/under）', async () => {
    configure();
    const r = await call('list_inputs', { under: '../' + OUT.split('/').pop() });
    expect(r.data.error).toMatchObject({ code: 'outside-locations', path: '/under' });
    expect(r.text).not.toContain(SECRET);
  });

  it('CSDB だけなら input-dirs-not-set、何も無ければ locations-not-set', async () => {
    process.env.S1000D_CSDB_DIR = C;
    expect((await call('list_inputs', {})).data.error.code).toBe('input-dirs-not-set');
    delete process.env.S1000D_CSDB_DIR;
    expect((await call('list_inputs', {})).data.error.code).toBe('locations-not-set');
  });

  it('上限: limit を超える分は _notes で次の offset を示す', async () => {
    configure();
    for (let i = 0; i < 3; i++) writeFileSync(join(A, `page-${i}.json`), '{}');
    const r = await call('list_inputs', { match: 'page-', limit: 2 });
    expect(r.data.total).toBe(3);
    expect(r.data.files).toHaveLength(2);
    expect(r.data._notes.join(' ')).toContain('offset 2');
  });
});
