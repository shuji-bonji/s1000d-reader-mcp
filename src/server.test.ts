/**
 * サーバを InMemoryTransport で叩き、ツール定義とハンドラの対応、各ツールの応答の形を確かめる。
 * テストデータは自作（券売機: 説明 DM、手順 DM、ACT、BREX 2 層、PM）。配布物は使わない。
 */
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { buildServer } from './server.js';
import { clearCaches, disposeValidator } from './services/context.js';
import { tools } from './tools/definitions.js';

const fixtures = join(dirname(fileURLToPath(import.meta.url)), '..', 'tests', 'fixtures');
const PROCED = 'KENBAIKI-A-10-20-00-00A-520A-A';
const DESCRIPT = 'KENBAIKI-A-10-20-00-00A-040A-D';

let client: Client;

/**
 * ツールを呼ぶ。0.26.0 で引数の csdbDirs を廃止したので、テストの中で渡した csdbDirs は、その呼び出しの間だけ
 * S1000D_CSDB_DIR に置き換える（CSDB は起動時の設定だけで決まる。設定は呼び出しごとに読み直される）
 */
async function call(name: string, args: Record<string, unknown>) {
  const { csdbDirs, ...rest } = args;
  const saved = process.env.S1000D_CSDB_DIR;
  if (Array.isArray(csdbDirs)) {
    process.env.S1000D_CSDB_DIR = (csdbDirs as string[]).join(delimiter);
    clearCaches();
  }
  let res;
  try {
    res = await client.callTool({ name, arguments: rest });
  } finally {
    if (Array.isArray(csdbDirs)) {
      if (saved === undefined) delete process.env.S1000D_CSDB_DIR;
      else process.env.S1000D_CSDB_DIR = saved;
      clearCaches();
    }
  }
  const text =
    (res.content as { type: string; text: string }[]).find((c) => c.type === 'text')?.text ?? '{}';
  let data: Record<string, unknown>;
  try {
    data = JSON.parse(text);
  } catch {
    data = { error: text };
  }
  return { isError: res.isError === true, data: data as any }; // eslint-disable-line @typescript-eslint/no-explicit-any
}

type Node = {
  kind: string;
  number?: string;
  text?: string;
  applicRefId?: string;
  applicability?: { state: string; displayText?: string; reason?: string };
  children: Node[];
};
const walk = (nodes: Node[], f: (n: Node) => void) => {
  for (const n of nodes) {
    f(n);
    walk(n.children, f);
  }
};

beforeAll(async () => {
  delete process.env.S1000D_SPEC_DIR;
  delete process.env.S1000D_CSDB_DIR;
  // 開発機の ~/.config/s1000d-stack/config.json を読まないよう、存在しない場所に向ける
  process.env.S1000D_CONFIG = join(tmpdir(), 's1000d-no-such-config.json');
  // テストデータと一時フォルダーのファイルを、引数の path で読めるようにする（入力の置き場所）
  process.env.S1000D_INPUT_DIRS = [fixtures, tmpdir()].join(delimiter);
  clearCaches();
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await buildServer().connect(serverTransport);
  client = new Client({ name: 'test', version: '0.0.0' });
  await client.connect(clientTransport);
});

afterAll(async () => {
  await client.close();
  disposeValidator();
});

describe('server', () => {
  it('instructions で「しないこと」を宣言している', () => {
    const text = client.getInstructions() ?? '';
    expect(text).toContain('does NOT');
    expect(text).toContain('undetermined');
    expect(text).toContain('S1000D_SPEC_DIR');
  });
  it('定義したツールがすべて登録されている', async () => {
    const listed = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(listed).toEqual(tools.map((t) => t.name).sort());
  });
  it('未知の引数は拒否される', async () => {
    const r = await call('list_data_modules', { csdbDirs: [fixtures], bogus: 1 });
    expect(r.isError).toBe(true);
  });
});

describe('list_data_modules', () => {
  it('include に dml / ddn を渡すと、読み取った内容と CSDB との照合の集計が付く', async () => {
    const r = await call('list_data_modules', { csdbDirs: [fixtures], include: ['dml', 'ddn'] });
    expect(r.isError).toBe(false);
    expect(r.data.page.total).toBe(2);
    const dml = r.data.objects.find((o: { kind: string }) => o.kind === 'dml');
    expect(dml).toMatchObject({
      dmlCode: 'KENBAIKI-K0001-S-2026-00001',
      issueInfo: { issueNumber: '001', inWork: '00' },
      issueDate: '2026-10-28',
      issueType: 'new',
      entryCount: 3,
      // 040 は found、022 は 002-00 を指すが CSDB は 001-00（版違い）、99 系は無い。手順 DM・ACT・PM の 3 件は DML に無い
      reconciliation: {
        found: 1,
        'issue-mismatch': 1,
        'not-found': 1,
        'not-checked': 0,
        notListedCount: 3,
      },
    });
    const ddn = r.data.objects.find((o: { kind: string }) => o.kind === 'ddn');
    expect(ddn).toMatchObject({
      ddnCode: 'KENBAIKI-K0001-K0002-2026-00001',
      dispatchFrom: 'KB Works',
      dispatchTo: '受け手',
      itemCount: 4,
      reconciliation: { found: 2, 'issue-mismatch': 1, 'not-found': 1, 'not-checked': 0 },
    });
    expect(r.data._notes.some((n: string) => n.includes('reconcile_dml'))).toBe(true);
  });
  it('CSDB の DM を題名付きで一覧にし、filter で絞れる', async () => {
    const all = await call('list_data_modules', { csdbDirs: [fixtures] });
    expect(all.data.page.total).toBe(5); // 説明、手順、ACT、BREX 2 層
    expect(all.data.countsBySchema).toMatchObject({
      descript: 1,
      proced: 1,
      appliccrossreftable: 1,
      brex: 2,
    });
    const proced = await call('list_data_modules', {
      csdbDirs: [fixtures],
      filter: { infoCode: '520' },
    });
    expect(proced.data.objects).toHaveLength(1);
    expect(proced.data.objects[0]).toMatchObject({
      dmc: PROCED,
      techName: '前面扉',
      infoName: '開け方',
      schemaName: 'proced',
      issue: '7',
      applicDisplayText: 'MV-50 と MV-60',
    });
    const text = await call('list_data_modules', {
      csdbDirs: [fixtures],
      filter: { text: '適用性' },
    });
    expect(text.data.objects.map((o: { infoName: string }) => o.infoName)).toEqual([
      '適用性相互参照表',
    ]);
    const pm = await call('list_data_modules', { csdbDirs: [fixtures], include: ['pm'] });
    expect(pm.data.objects[0]).toMatchObject({
      kind: 'pm',
      pmc: 'KENBAIKI-K0001-OPM01-00',
      techName: '券売機 操作マニュアル',
    });
  });
  it('CSDB が無ければ no-csdb（isError ではなく、writer と同じ形。#2）', async () => {
    const r = await call('list_data_modules', {});
    expect(r.isError).toBe(false);
    expect(r.data.error).toMatchObject({ code: 'no-csdb', path: '/' });
    expect(r.data.error.detail).toContain('S1000D_CSDB_DIR');
  });

  it('S1000D_CSDB_DIR の存在しないフォルダーは探さず、_notes で知らせる（#3。0.26.0 から引数の csdbDirs は無く、設定だけ）', async () => {
    const empty = mkdtempSync(join(tmpdir(), 's1000d-reader-mcp-empty-'));
    const nowhere = join(tmpdir(), 's1000d-reader-mcp-no-such-csdb');
    process.env.S1000D_CSDB_DIR = fixtures;
    clearCaches();
    try {
      const fromEnv = await call('list_data_modules', {});
      expect(fromEnv.data.searched).toEqual([fixtures]);
      const r = await call('list_data_modules', { csdbDirs: [empty, nowhere] });
      expect(r.data.searched).toEqual([empty]);
      expect(r.data.page.total).toBe(0);
      expect(r.data._notes.join(' ')).toContain(nowhere);
      const only = await call('list_data_modules', { csdbDirs: [nowhere] });
      expect(only.data.error.code).toBe('no-csdb');
      expect(only.data.error.detail).toContain(nowhere);
    } finally {
      delete process.env.S1000D_CSDB_DIR;
      clearCaches();
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe('read_data_module', () => {
  it('内容部の先頭の参照の一覧（content/refs）を content.refs に返し、題名を落とさない。BOM で始まる XML も読める', async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<dmodule xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="http://www.s1000d.org/S1000D_4-1/xml_schema_flat/descript.xsd">
<identAndStatusSection><dmAddress><dmIdent>
  <dmCode modelIdentCode="KENBAIKI" systemDiffCode="A" systemCode="10" subSystemCode="0" subSubSystemCode="0" assyCode="00" disassyCode="00" disassyCodeVariant="A" infoCode="040" infoCodeVariant="A" itemLocationCode="D"/>
  <language languageIsoCode="ja" countryIsoCode="JP"/><issueInfo issueNumber="001" inWork="00"/>
</dmIdent><dmAddressItems><issueDate year="2026" month="11" day="28"/><dmTitle><techName>券売機</techName><infoName>概要</infoName></dmTitle></dmAddressItems></dmAddress>
<dmStatus><security securityClassification="01"/></dmStatus></identAndStatusSection>
<content><refs><dmRef><dmRefIdent><dmCode modelIdentCode="KENBAIKI" systemDiffCode="A" systemCode="10" subSystemCode="0" subSubSystemCode="0" assyCode="00" disassyCode="00" disassyCodeVariant="A" infoCode="520" infoCodeVariant="A" itemLocationCode="D"/></dmRefIdent><dmRefAddressItems><dmTitle><techName>券売機</techName><infoName>電源の切り方</infoName></dmTitle></dmRefAddressItems></dmRef></refs>
<description><para>本文。</para></description></content></dmodule>`;
    const r = await call('read_data_module', { xml, verify: 'none', csdbDirs: [fixtures] });
    expect(r.isError).toBe(false);
    expect(r.data.content.refs).toEqual([
      expect.objectContaining({
        kind: 'dmRef',
        target: 'KENBAIKI-A-10-00-00-00A-520A-D',
        title: '券売機 - 電源の切り方',
      }),
    ]);
    expect(JSON.stringify(r.data.content.blocks)).not.toContain('電源の切り方');
    const bom = await call('read_data_module', {
      xml: String.fromCharCode(0xfeff) + xml,
      verify: 'none',
      csdbDirs: [fixtures],
    });
    expect(bom.isError).toBe(false);
    expect(bom.data.content.refs).toEqual(r.data.content.refs);
    expect(bom.data.target.issue).toBe('4.1');
  });
  it('管理された内容の印（authorityName・authorityDocument。Issue 4.0〜4.2）を、節点の authority に返す', async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<dmodule xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="http://www.s1000d.org/S1000D_4-2/xml_schema_flat/descript.xsd">
<identAndStatusSection><dmAddress><dmIdent>
  <dmCode modelIdentCode="KENBAIKI" systemDiffCode="A" systemCode="10" subSystemCode="0" subSubSystemCode="0" assyCode="00" disassyCode="00" disassyCodeVariant="A" infoCode="040" infoCodeVariant="A" itemLocationCode="D"/>
  <language languageIsoCode="ja" countryIsoCode="JP"/><issueInfo issueNumber="001" inWork="00"/>
</dmIdent><dmAddressItems><issueDate year="2026" month="11" day="29"/><dmTitle><techName>券売機</techName><infoName>概要</infoName></dmTitle></dmAddressItems></dmAddress>
<dmStatus><security securityClassification="01"/></dmStatus></identAndStatusSection>
<content><description><levelledPara authorityName="xyz" authorityDocument="xyz-prod-1"><title>追加の説明</title><para>受け取った側が足した内容。</para></levelledPara><levelledPara><title>元の説明</title><para>本文。</para></levelledPara></description></content></dmodule>`;
    const r = await call('read_data_module', { xml, verify: 'none', csdbDirs: [fixtures] });
    expect(r.isError).toBe(false);
    expect(r.data.content.blocks.map((n: { authority?: unknown }) => n.authority)).toEqual([
      { name: 'xyz', document: 'xyz-prod-1' },
      undefined,
    ]);
  });
  it('内容を管理する機関（Issue 7 の controlAuthority）を、identAndStatus.controlAuthorities と節点の controlAuthorityRefs に返す', async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<dmodule xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="http://www.s1000d.org/S1000D_7/xml_schema_flat/descript.xsd">
<identAndStatusSection><dmAddress><dmIdent>
  <dmCode modelIdentCode="KENBAIKI" systemDiffCode="A" systemCode="10" subSystemCode="0" subSubSystemCode="0" assyCode="00" disassyCode="00" disassyCodeVariant="A" infoCode="040" infoCodeVariant="A" itemLocationCode="D"/>
  <language languageIsoCode="ja" countryIsoCode="JP"/><issueInfo issueNumber="001" inWork="00"/>
</dmIdent><dmAddressItems><issueDate year="2026" month="11" day="29"/><dmTitle><techName>券売機</techName><infoName>概要</infoName></dmTitle></dmAddressItems></dmAddress>
<dmStatus><security securityClassification="01"/><controlAuthorityGroup><controlAuthority id="ca-0001" controlAuthorityType="cat01" controlAuthoritySource="XYZ" controlAuthorityValue="XYZ-2026-01"><controlAuthorityText><para>変更しない文。</para></controlAuthorityText></controlAuthority><controlAuthority id="ca-0002" controlAuthorityType="cat10"/></controlAuthorityGroup></dmStatus></identAndStatusSection>
<content><description><levelledPara controlAuthorityRefs="ca-0001 ca-0002"><title>管理された説明</title><para>本文。</para></levelledPara><levelledPara><title>元の説明</title><para>本文。</para></levelledPara></description></content></dmodule>`;
    const r = await call('read_data_module', { xml, verify: 'none', csdbDirs: [fixtures] });
    expect(r.isError).toBe(false);
    expect(r.data.identAndStatus.controlAuthorities).toEqual([
      { id: 'ca-0001', type: 'cat01', source: 'XYZ', value: 'XYZ-2026-01', text: '変更しない文。' },
      { id: 'ca-0002', type: 'cat10' },
    ]);
    expect(
      r.data.content.blocks.map((n: { controlAuthorityRefs?: string[] }) => n.controlAuthorityRefs),
    ).toEqual([['ca-0001', 'ca-0002'], undefined]);
  });
  it('comment は、commentStatus の security から securityClassification を読む（Grok Build の所見 F-09）', async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<comment xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="http://www.s1000d.org/S1000D_7/xml_schema_flat/comment.xsd">
  <identAndStatusSection>
    <commentAddress>
      <commentIdent>
        <commentCode modelIdentCode="KENBAIKI" senderIdent="K0001" yearOfDataIssue="2026" seqNumber="00001" commentType="q"/>
        <language languageIsoCode="ja" countryIsoCode="JP"/>
      </commentIdent>
      <commentAddressItems><commentTitle>確認</commentTitle><issueDate year="2026" month="11" day="24"/></commentAddressItems>
    </commentAddress>
    <commentStatus><security securityClassification="03"/></commentStatus>
  </identAndStatusSection>
  <commentContent><simplePara>確認してください。</simplePara></commentContent>
</comment>`;
    const r = await call('read_data_module', { xml, verify: 'none', csdbDirs: [fixtures] });
    expect(r.data.securityClassification.dataModule).toBe('03');
    expect(r.data.securityClassification.note).not.toMatch(/declares no securityClassification/);
  });
  it('応答の先頭に securityClassification（DM の値と本文の要素の値）が必ず付き、本文には size が付く', async () => {
    const r = await call('read_data_module', { dmc: PROCED, csdbDirs: [fixtures] });
    expect(Object.keys(r.data).slice(0, 2)).toEqual(['target', 'securityClassification']);
    expect(r.data.securityClassification.dataModule).toBe('01');
    expect(r.data.securityClassification.inContent).toEqual({ '02': 1 });
    expect(r.data.content.size.nodes).toBeGreaterThan(5);
    expect(r.data.content.size.chars).toBeGreaterThan(0);
    expect(r.data.content.size.byKind.step).toBe(5);
    const first: Node = r.data.content.blocks.find((n: Node) => n.kind === 'step');
    expect((first as unknown as { securityClassification?: string }).securityClassification).toBe(
      '02',
    );
  });
  it('section "outline" は見出し・番号・最初の 1 文・部分木の大きさだけを返し、本文と参照は返さない', async () => {
    const r = await call('read_data_module', {
      dmc: PROCED,
      csdbDirs: [fixtures],
      section: 'outline',
      product: { attributes: { model: 'MV-60' } },
    });
    expect(r.isError).toBe(false);
    expect(r.data.identAndStatus).toBeUndefined();
    expect(r.data.references).toBeUndefined();
    expect(r.data.content.blocks).toBeUndefined();
    expect(r.data.content.size.byKind.step).toBe(5);
    const outline = r.data.content.outline as Array<Record<string, unknown>>;
    const top = outline.find((n) => n.kind === 'step' && n.number === '1') as {
      firstSentence: string;
      size: { nodes: number; chars: number; admonitions: Record<string, number> };
      children: Array<{ number: string; applicability?: { state: string } }>;
      text?: string;
    };
    expect(top.text).toBeUndefined();
    expect(top.firstSentence).toMatch(/前面扉を開ける/);
    expect(top.size.nodes).toBeGreaterThan(1);
    expect(top.children.map((c) => c.number)).toEqual(['1.1', '1.2']);
    expect(top.children[1]!.applicability?.state).toBe('applicable');
    expect(r.data._notes.some((n: string) => n.includes('section "outline"'))).toBe(true);
    const shallow = await call('read_data_module', {
      dmc: PROCED,
      csdbDirs: [fixtures],
      section: 'outline',
      outlineDepth: 1,
    });
    expect(
      (shallow.data.content.outline as Array<{ children: unknown[] }>).every(
        (n) => n.children.length === 0,
      ),
    ).toBe(true);
  });
  it('includeLocation: true のときだけ、本文と概要の節点に location（path・line・column）が付く', async () => {
    const plain = await call('read_data_module', {
      dmc: PROCED,
      csdbDirs: [fixtures],
      section: 'content',
    });
    type Located = {
      kind: string;
      number?: string;
      location: { path: string; line?: number };
      children: Located[];
    };
    const has = (nodes: Array<Record<string, unknown>>): boolean =>
      nodes.some(
        (n) => 'location' in n || has((n.children as Array<Record<string, unknown>>) ?? []),
      );
    expect(has(plain.data.content.blocks)).toBe(false);

    const located = await call('read_data_module', {
      dmc: PROCED,
      csdbDirs: [fixtures],
      section: 'content',
      includeLocation: true,
    });
    const steps = (located.data.content.blocks as Located[]).filter((n) => n.kind === 'step');
    expect(steps[0]!.location.path).toBe(
      '/dmodule/content/procedure/mainProcedure/proceduralStep[1]',
    );
    expect(typeof steps[0]!.location.line).toBe('number');
    expect(steps[0]!.children.every((c) => typeof c.location.path === 'string')).toBe(true);
    expect(located.data._notes.some((n: string) => n.includes('edit_data_module'))).toBe(true);

    const outline = await call('read_data_module', {
      dmc: PROCED,
      csdbDirs: [fixtures],
      section: 'outline',
      includeLocation: true,
    });
    const top = (outline.data.content.outline as Located[]).find((n) => n.number === '1');
    expect(top!.location.path).toBe('/dmodule/content/procedure/mainProcedure/proceduralStep[1]');
  });

  it('更新の理由・変更の印を返し、手順の textLocations は includeLocation: true のときだけ返す', async () => {
    const xml = `<?xml version="1.0" encoding="UTF-8"?>
<dmodule xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:noNamespaceSchemaLocation="http://www.s1000d.org/S1000D_7/xml_schema_flat/proced.xsd">
<identAndStatusSection><dmAddress><dmIdent>
  <dmCode modelIdentCode="KENBAIKI" systemDiffCode="A" systemCode="10" subSystemCode="2" subSubSystemCode="0" assyCode="00" disassyCode="00" disassyCodeVariant="A" infoCode="520" infoCodeVariant="B" itemLocationCode="A"/>
  <language languageIsoCode="ja" countryIsoCode="JP"/><issueInfo issueNumber="002" inWork="01"/>
</dmIdent></dmAddress><dmStatus issueType="changed"><reasonForUpdate id="rfu-0001" updateReasonType="urt02" updateHighlight="1"><simplePara>手順を足した。</simplePara></reasonForUpdate></dmStatus></identAndStatusSection>
<content><procedure><mainProcedure>
  <proceduralStep changeType="add" changeMark="1" reasonForUpdateRefIds="rfu-0001"><para>扉を開ける。</para><para changeType="modify" changeMark="1" reasonForUpdateRefIds="rfu-0001">鍵を回す。</para></proceduralStep>
</mainProcedure></procedure></content></dmodule>`;
    const plain = await call('read_data_module', { xml, csdbDirs: [fixtures] });
    expect(plain.isError).toBe(false);
    expect(plain.data.identAndStatus.reasonForUpdates).toEqual([
      {
        id: 'rfu-0001',
        updateReasonType: 'urt02',
        updateHighlight: '1',
        paragraphs: ['手順を足した。'],
      },
    ]);
    const step = plain.data.content.blocks[0];
    expect(step.change).toEqual({
      changeType: 'add',
      changeMark: '1',
      reasonForUpdateRefIds: ['rfu-0001'],
    });
    expect(step.text).toBe('扉を開ける。 鍵を回す。');
    // 手順の text にまとめた段落の印は、節点が無いので changeMarks だけに入る（場所は includeLocation が無くても返す）
    expect(
      plain.data.content.changeMarks.map((m: { element: string; path: string }) => [
        m.element,
        m.path,
      ]),
    ).toEqual([
      ['proceduralStep', '/dmodule/content/procedure/mainProcedure/proceduralStep'],
      ['para', '/dmodule/content/procedure/mainProcedure/proceduralStep/para[2]'],
    ]);
    expect('location' in step).toBe(false);
    expect('textLocations' in step).toBe(false);

    const located = await call('read_data_module', {
      xml,
      csdbDirs: [fixtures],
      includeLocation: true,
    });
    expect(
      located.data.content.blocks[0].textLocations.map((l: { path: string }) => l.path),
    ).toEqual([
      '/dmodule/content/procedure/mainProcedure/proceduralStep/para[1]',
      '/dmodule/content/procedure/mainProcedure/proceduralStep/para[2]',
    ]);
    expect(located.data._notes.some((n: string) => n.includes('textLocations[i].path'))).toBe(true);

    // 概要には textLocations を付けない。_notes は、付かないことと読み直し方を書く
    const locatedOutline = await call('read_data_module', {
      xml,
      csdbDirs: [fixtures],
      section: 'outline',
      includeLocation: true,
    });
    const outlineStep = locatedOutline.data.content.outline[0];
    expect(typeof outlineStep.location.path).toBe('string');
    expect('textLocations' in outlineStep).toBe(false);
    const outlineNotes = locatedOutline.data._notes.join(' ');
    expect(outlineNotes).toContain('The outline has no "textLocations"');
    expect(outlineNotes).not.toContain('textLocations[i].path');

    // 概要にも changeMarks が付く。印の無い DM では空の配列
    const outline = await call('read_data_module', {
      xml,
      csdbDirs: [fixtures],
      section: 'outline',
    });
    expect(outline.data.content.changeMarks).toHaveLength(2);
    const none = await call('read_data_module', { dmc: PROCED, csdbDirs: [fixtures] });
    expect(none.data.content.changeMarks).toEqual([]);
    expect(none.data.identAndStatus.reasonForUpdates).toBeUndefined();
  });

  it('文書の版と違う版の XSD しか無いと、読んだうえで schema-not-found と足りない版、入手までの操作を返す（#33）', async () => {
    // 置いてある XSD は Issue 4.2 だけ（版だけを書いた自作の brex.xsd）。フィクスチャの DM は Issue 7
    const spec = mkdtempSync(join(tmpdir(), 's1000d-reader-mcp-spec-'));
    const flat = join(spec, 'schemas', 'xml_schema_flat');
    mkdirSync(flat, { recursive: true });
    writeFileSync(
      join(flat, 'brex.xsd'),
      '<?xml version="1.0"?><xs:schema xmlns:xs="http://www.w3.org/2001/XMLSchema"><xs:annotation><xs:documentation>Issue number: 4.2</xs:documentation></xs:annotation><xs:element name="dmodule"/></xs:schema>',
    );
    process.env.S1000D_SPEC_DIR = spec;
    clearCaches();
    try {
      const r = await call('read_data_module', { dmc: PROCED, csdbDirs: [fixtures] });
      expect(r.isError).toBe(false);
      expect(r.data.identAndStatus.techName).toBe('前面扉');
      expect(r.data.verification.target.issue).toBe('7');
      expect(r.data.verification.schema.state).toBe('schema-not-found');
      expect(r.data.verification.schema.missingIssue).toEqual({ needed: '7', found: ['4.2'] });
      expect(r.data._notes[0]).toContain('XSD validation was NOT run');
      expect(r.data._notes[0]).toContain('Issue 7');
      expect(r.data._notes[0]).toContain('https://users.s1000d.org/');
    } finally {
      delete process.env.S1000D_SPEC_DIR;
      clearCaches();
      rmSync(spec, { recursive: true, force: true });
    }
    // 配布物が無いとき（no-schema-dir）は、この注記は付かない
    const none = await call('read_data_module', { dmc: PROCED, csdbDirs: [fixtures] });
    expect(none.data.verification.schema.missingIssue).toBeUndefined();
    expect(none.data._notes.some((n: string) => n.includes('NOT run'))).toBe(false);
  });

  it('product 無し: 本文の構造と verification を返し、適用性は undetermined で displayText だけ', async () => {
    const r = await call('read_data_module', { dmc: PROCED, csdbDirs: [fixtures] });
    expect(r.isError).toBe(false);
    expect(r.data.verification.schema.state).toBe('schema-not-found');
    expect(r.data.verification.brex.state).toBe('not-run');
    expect(r.data.identAndStatus.techName).toBe('前面扉');
    expect(r.data.identAndStatus.applicability).toMatchObject({
      state: 'undetermined',
      displayText: 'MV-50 と MV-60',
      reason: 'product not given',
    });
    expect(r.data.content.kind).toBe('proced');
    const steps: Node[] = [];
    walk(r.data.content.blocks, (n) => n.kind === 'step' && steps.push(n));
    expect(steps.map((s) => s.number)).toEqual(['1', '1.1', '1.2', '2', '3']);
    expect(steps[0].text).toContain('[→ seq-0001]');
    expect(steps[0].text).toContain('[→ KENBAIKI-A-10-20-00-00A-040A-D]');
    const applic = steps.filter((s) => s.applicability);
    expect(applic.map((s) => s.applicability!.state)).toEqual(['undetermined', 'undetermined']);
    expect(applic[0].applicability!.displayText).toBe('MV-60 だけ');
    expect(JSON.stringify(r.data)).not.toContain('applicPropertyValues'); // 式は返さない
    expect(
      r.data.references.resolved.some(
        (x: { kind: string; infoName?: string }) => x.kind === 'dmRef' && x.infoName === '説明',
      ),
    ).toBe(true);
    expect(r.data.references.unresolved.map((u: { reason: string }) => u.reason)).toEqual([
      'file-not-found',
    ]); // ICN の PNG は無い
    expect(r.data._notes.join(' ')).toContain('No product was given');
  });

  it('product あり: 判定が切り替わり、omitNotApplicable で省ける', async () => {
    const mv60 = { attributes: { model: 'MV-60', version: '3', site: 'indoor' } };
    const r = await call('read_data_module', {
      dmc: PROCED,
      csdbDirs: [fixtures],
      product: mv60,
      section: 'content',
    });
    expect(r.data.identAndStatus).toBeUndefined();
    const states: Record<string, string> = {};
    walk(
      r.data.content.blocks,
      (n) => n.applicability && (states[n.applicRefId!] = n.applicability.state),
    );
    expect(states).toEqual({ 'app-mv60': 'applicable', 'app-outdoor': 'notApplicable' });

    const omitted = await call('read_data_module', {
      dmc: PROCED,
      csdbDirs: [fixtures],
      product: mv60,
      omitNotApplicable: true,
      verify: 'none',
    });
    const refIds: string[] = [];
    walk(omitted.data.content.blocks, (n) => n.applicRefId && refIds.push(n.applicRefId));
    expect(refIds).toEqual(['app-mv60']);
    expect(omitted.data._notes.join(' ')).toContain('1 block(s)');
    expect(omitted.data.verification.schema.state).toBe('not-run');

    const partial = await call('read_data_module', {
      dmc: PROCED,
      csdbDirs: [fixtures],
      product: { attributes: { model: 'MV-50' } },
    });
    expect(partial.data.identAndStatus.applicability.state).toBe('applicable');
    const outdoor = partial.data.content.blocks.find((b: Node) => b.applicRefId === 'app-outdoor');
    expect(outdoor.applicability).toMatchObject({
      state: 'undetermined',
      reason: 'product has no value for: site',
    });
  });

  it('verify=full で BREX と参照も検証する', async () => {
    const r = await call('read_data_module', {
      path: join(fixtures, 'DMC-KENBAIKI-A-10-20-00-00A-040A-D_002-01_JA-JP.XML'),
      csdbDirs: [fixtures],
      verify: 'full',
      section: 'identAndStatus',
    });
    expect(r.data.verification.brex.layers).toBe(2);
    expect(['passed', 'violations']).toContain(r.data.verification.brex.state);
    expect(r.data.verification.references.state).toBe('unresolved');
    expect(r.data.content).toBeUndefined();
  });

  it('product なしでも、表示文だけの適用性は applicable で、_notes は「すべて undetermined」と書かない', async () => {
    const r = await call('read_data_module', {
      path: join(fixtures, 'DMC-KENBAIKI-A-10-20-00-00A-040A-D_002-01_JA-JP.XML'),
      csdbDirs: [fixtures],
      section: 'identAndStatus',
    });
    expect(r.data.identAndStatus.applicability).toMatchObject({
      state: 'applicable',
      reason: 'no expression (display text only)',
    });
    const notes = r.data._notes.join(' ');
    expect(notes).toContain('No product was given');
    expect(notes).toContain('display text only is "applicable"');
    expect(notes).not.toContain('everywhere');
  });

  it('無い DMC はエラー', async () => {
    const r = await call('read_data_module', {
      dmc: 'KENBAIKI-A-99-00-00-00A-040A-D',
      csdbDirs: [fixtures],
    });
    expect(r.isError).toBe(false);
    expect(r.data.error).toMatchObject({ code: 'not-found', path: '/dmc' });
    expect(r.data.error.detail).toContain('was not found');
    const file = await call('read_data_module', { path: join(fixtures, 'no-such.XML') });
    expect(file.data.error).toMatchObject({ code: 'file-not-found', path: '/path' });
  });
});

describe('describe_applicability', () => {
  it('ACT の属性と DM の applic 文を返し、何も判定しない', async () => {
    const r = await call('describe_applicability', { dmc: PROCED, csdbDirs: [fixtures] });
    expect(r.data.act.productAttributes.map((a: { id: string }) => a.id)).toEqual([
      'serial',
      'model',
      'version',
      'site',
    ]);
    expect(r.data.act.productAttributes[1].enumerations).toEqual(['MV-50|MV-60']);
    expect(r.data.cct).toBeUndefined();
    expect(r.data.pct).toBeUndefined();
    expect(
      r.data.statements.map(
        (s: { id?: string; isDmLevel: boolean }) => s.id ?? (s.isDmLevel ? 'dm' : '?'),
      ),
    ).toEqual(['dm', 'app-mv60', 'app-outdoor']);
    expect(r.data.propertiesUsedByStatements.sort()).toEqual(['model', 'site']);
    expect(JSON.stringify(r.data)).not.toContain('applicPropertyValues="');
  });
  it('ACT の参照が無い DM では、同じモデル識別コードの ACT を探す', async () => {
    const r = await call('describe_applicability', { dmc: DESCRIPT, csdbDirs: [fixtures] });
    expect(r.data.act).toBeDefined();
  });
});

describe('read_publication_module / resolve_reference', () => {
  it('PM を目次として読み、dmRef を CSDB で解決する', async () => {
    const r = await call('read_publication_module', {
      pmc: 'KENBAIKI-K0001-OPM01-00',
      csdbDirs: [fixtures],
    });
    expect(r.data.identAndStatus).toMatchObject({
      pmTitle: '券売機 操作マニュアル',
      issueDate: '2026-10-25',
    });
    const top = r.data.entries[0];
    expect(top.title).toBe('操作');
    expect(top.children[0]).toMatchObject({ kind: 'entry', target: DESCRIPT });
    expect(top.children[0].resolved).toMatchObject({ techName: '指定席券売機', infoName: '説明' });
    const sub = top.children[1];
    expect(sub.title).toBe('保守');
    expect(sub.children[0].resolved).toMatchObject({ techName: '前面扉' });
    expect(sub.children[1]).toMatchObject({
      target: 'KENBAIKI-A-99-00-00-00A-520A-A',
      unresolved: 'not-found',
    });
  });
  it('DMC は版の降順で、ICN は宣言から探す', async () => {
    const d = await call('resolve_reference', { dmc: 'DMC-' + DESCRIPT, csdbDirs: [fixtures] });
    expect(d.data.found).toHaveLength(1);
    expect(d.data.found[0]).toMatchObject({
      infoName: '説明',
      issueInfo: { issueNumber: '002', inWork: '01' },
    });
    const icn = await call('resolve_reference', {
      icn: 'ICN-KENBAIKI-A-102000-0-K0001-00002-A-01-1',
      fromPath: join(fixtures, 'DMC-KENBAIKI-A-10-20-00-00A-520A-A_001-00_JA-JP.XML'),
      csdbDirs: [fixtures],
    });
    expect(icn.data.declared).toEqual({
      systemId: 'ICN-KENBAIKI-A-102000-0-K0001-00002-A-01-1.PNG',
      notation: 'png',
    });
    expect(icn.data.found).toEqual([]);
  });
  it('IMF が無ければエラー', async () => {
    const r = await call('read_icn_metadata', { icn: 'C0419-NOTHING', csdbDirs: [fixtures] });
    expect(r.isError).toBe(false);
    expect(r.data.error).toMatchObject({ code: 'not-found', path: '/icn' });
  });
});

describe('securityClassification（PM）', () => {
  it('read_publication_module の応答にも先頭に付く', async () => {
    const r = await call('read_publication_module', {
      pmc: 'KENBAIKI-K0001-OPM01-00',
      csdbDirs: [fixtures],
    });
    expect(r.isError).toBe(false);
    expect(Object.keys(r.data)[0]).toBe('securityClassification');
    expect(r.data.securityClassification).toHaveProperty('inContent');
  });
});

describe('起動後に増えたファイル', () => {
  it('索引を作った後に DM を足すと、次の list_data_modules から見える', async () => {
    clearCaches();
    const csdb = mkdtempSync(join(tmpdir(), 's1000d-reader-mcp-fresh-'));
    try {
      for (const f of readdirSync(fixtures)) copyFileSync(join(fixtures, f), join(csdb, f));
      const before = await call('list_data_modules', { csdbDirs: [csdb] });
      expect(before.data.page.total).toBe(5);

      // サーバーを動かしたまま、別のプロセス（writer など）が DM を書いた状況
      const added = 'DMC-KENBAIKI-A-10-20-00-00A-040A-D_003-00_JA-JP.XML';
      copyFileSync(
        join(fixtures, 'DMC-KENBAIKI-A-10-20-00-00A-040A-D_002-01_JA-JP.XML'),
        join(csdb, added),
      );
      const after = await call('list_data_modules', { csdbDirs: [csdb] });
      expect(after.data.page.total).toBe(6);
    } finally {
      rmSync(csdb, { recursive: true, force: true });
      clearCaches();
    }
  });
});

describe('target に、DM 以外の文書の識別が入る（#41）', () => {
  it('read_data_module: DML を XML の文字列で渡しても、target と verification.target に dmlCode と発行番号が入る', async () => {
    const xml = readFileSync(join(fixtures, 'DML-KENBAIKI-K0001-S-2026-00001_001-00.XML'), 'utf8');
    const r = await call('read_data_module', {
      xml,
      section: 'identAndStatus',
      verify: 'none',
      csdbDirs: [fixtures],
    });
    const expected = {
      dmlCode: {
        modelIdentCode: 'KENBAIKI',
        senderIdent: 'K0001',
        dmlType: 's',
        yearOfDataIssue: '2026',
        seqNumber: '00001',
      },
      issueInfo: { issueNumber: '001', inWork: '00' },
      schemaName: 'dml',
    };
    expect(r.data.target).toMatchObject(expected);
    expect(r.data.verification.target).toMatchObject(expected);
  });
});
