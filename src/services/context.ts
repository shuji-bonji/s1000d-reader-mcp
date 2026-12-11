/**
 * 読み取りに使うもの（CSDB の索引、XSD の検証器、BREX の解決器、適用性リポジトリ）をまとめて作る。
 * ACT・CCT・PCT の探索は core 0.3.0 の findApplicTables（以前はここにあった）。
 * 探索・検証・判定の処理はすべて s1000d-core。ここは環境変数とツール引数の解釈、索引の使い回しだけ。
 * CSDB の中身は索引の `read()`（core 0.5.0 の `CsdbSource`）から読み、`readFileSync` はツール引数の `path` にだけ使う。
 */
import { existsSync, readFileSync, statSync } from 'node:fs';
import {
  assertPathAllowed,
  resolveAllowedDirs,
  CsdbIndex,
  buildApplicRepository,
  createDirectoryBrexResolver,
  defaultXmlEngine,
  findSchemaDirs,
  fingerprintDirs,
  parseDmc,
  parsePmc,
  readApplicStatements,
  type ApplicStatement,
  type BrexResolver,
  type CsdbObject,
  type DmCode,
  type SchemaDir,
} from '@shuji-bonji/s1000d-core';
import { Libxml2SchemaValidator } from '@shuji-bonji/s1000d-core/xsd-libxml2';
import { ToolInputError } from '../errors.js';
import {
  ENV,
  csdbDirs,
  specDir,
  specDirHint,
  stackConfig,
  stackConfigWarnings,
} from '../config.js';

export interface ContextOptions {
  /** ツール引数で追加されたフォルダー */
  extraDirs?: string[];
}

function existingDirs(dirs: string[]): string[] {
  return [...new Set(dirs.filter((d) => existsSync(d) && statSync(d).isDirectory()))];
}

/**
 * 指定されたフォルダーの並び。ツール引数の `csdbDirs` を渡したときはそれだけを使い、
 * 設定（S1000D_CSDB_DIR・設定ファイルの csdbDirs）は使わない。渡さないときは設定を使う
 */
function requestedCsdbDirs(options: ContextOptions): string[] {
  if (options.extraDirs !== undefined && options.extraDirs.length > 0) {
    // ツールの引数で渡したフォルダーは、許可したフォルダー（S1000D_ALLOWED_DIRS）の中に限る。設定の CSDB は確かめない
    const allowed = resolveAllowedDirs();
    options.extraDirs.forEach((d, i) => assertPathAllowed(d, `csdbDirs/${i}`, allowed));
    return options.extraDirs;
  }
  return csdbDirs();
}

/** CSDB として探すフォルダー（ツール引数の csdbDirs があればそれだけ。無ければ S1000D_CSDB_DIR・設定ファイル） */
export function csdbSearchDirs(options: ContextOptions = {}): string[] {
  return existingDirs(requestedCsdbDirs(options));
}

/** 指定されたのに、存在しない（またはフォルダーでない）ために使わなかったもの */
export function missingCsdbDirs(options: ContextOptions = {}): string[] {
  return [
    ...new Set(
      requestedCsdbDirs(options).filter((d) => !(existsSync(d) && statSync(d).isDirectory())),
    ),
  ];
}

/** 使わなかったフォルダーの注記（無ければ空） */
export function missingCsdbDirsNotes(options: ContextOptions = {}): string[] {
  const missing = missingCsdbDirs(options);
  if (missing.length === 0) return [];
  const from =
    options.extraDirs !== undefined && options.extraDirs.length > 0
      ? 'the csdbDirs argument'
      : `${ENV.csdbDirs} / the config file`;
  return [
    `These CSDB folders from ${from} do not exist or are not folders, and were not searched: ${missing.join(', ')}`,
  ];
}

/** BREX を探すフォルダー（CSDB ＋ 配布物） */
export function brexSearchDirs(options: ContextOptions = {}): string[] {
  const spec = specDir();
  return existingDirs([...csdbSearchDirs(options), ...(spec ? [spec] : [])]);
}

let validator: Libxml2SchemaValidator | undefined;
export function schemaValidator(): Libxml2SchemaValidator {
  validator ??= new Libxml2SchemaValidator();
  return validator;
}
export function disposeValidator(): void {
  validator?.dispose();
  validator = undefined;
}

const schemaDirCache = new Map<string, SchemaDir[]>();
/** `S1000D_SPEC_DIR` の下の xml_schema_flat/（データ辞書の写しは除く）。未設定なら空 */
export function schemaDirs(): SchemaDir[] {
  const spec = specDir();
  if (!spec || !existsSync(spec)) return [];
  // 利用者が優先すると選んだ XSD のフォルダー（S1000D_SCHEMA_DIR か、設定ファイルの schemaDirs）
  const preferred = stackConfig().schemaDirs ?? [];
  const key = [spec, ...preferred].join('\0');
  let dirs = schemaDirCache.get(key);
  if (!dirs) {
    dirs = findSchemaDirs([spec], { preferred }).filter(
      (d) => !/(^|[\\/])data_dictionary[^\\/]*[\\/]/i.test(d.dir),
    );
    schemaDirCache.set(key, dirs);
  }
  return dirs;
}

/** 索引と、それを作ったときのフォルダーの指紋 */
interface IndexEntry {
  index: CsdbIndex;
  fingerprint: string;
}
const indexCache = new Map<string, IndexEntry>();
/**
 * CSDB の索引。フォルダーの組み合わせごとに覚えるが、呼ぶたびに指紋（core の `fingerprintDirs`:
 * 相対パス・大きさ・更新時刻。ファイルの中身は読まない）を取り直し、索引を作ったときと違えば作り直す。
 * プロセスが動いている間に writer などが足した DM・PM・ICN も、次の呼び出しから見える
 */
export function csdbIndex(options: ContextOptions = {}): CsdbIndex | undefined {
  const dirs = csdbSearchDirs(options);
  if (dirs.length === 0) return undefined;
  const key = dirs.join('\0');
  const fingerprint = fingerprintDirs(dirs);
  let entry = indexCache.get(key);
  if (!entry || entry.fingerprint !== fingerprint) {
    entry = { index: CsdbIndex.fromDirs(dirs), fingerprint };
    indexCache.set(key, entry);
  }
  return entry.index;
}
/** テスト用。`schemaDirCache`（配布物の XSD のフォルダー）は配布物が変わらない前提で覚え続ける */
export function clearCaches(): void {
  indexCache.clear();
  schemaDirCache.clear();
}

export function brexResolver(options: ContextOptions = {}): BrexResolver {
  return createDirectoryBrexResolver(brexSearchDirs(options));
}

export function configNotes(options: ContextOptions = {}): string[] {
  const notes: string[] = [...stackConfigWarnings(), ...missingCsdbDirsNotes(options)];
  if (!specDir()) {
    notes.push(
      `${ENV.specDir} is not set: verification.schema is reported as schema-not-found. ${specDirHint()}`,
    );
  } else if (schemaDirs().length === 0) {
    notes.push(
      `No xml_schema_flat/ folder (containing brex.xsd) was found under ${ENV.specDir}=${specDir()}.`,
    );
  }
  if (csdbSearchDirs(options).length === 0) {
    notes.push(
      `No CSDB folders: set ${ENV.csdbDirs}, add "csdbDirs" to ${stackConfig().configPath}, or pass "csdbDirs". References cannot be resolved and ACT/CCT/PCT cannot be found.`,
    );
  }
  return notes;
}

/** CSDB のフォルダーが 1 つも無いときの誤り。使わなかったフォルダーがあれば詳細に書く */
export function noCsdbError(options: ContextOptions = {}, purpose = ''): ToolInputError {
  const missing = missingCsdbDirs(options);
  return new ToolInputError(
    'no-csdb',
    '/csdbDirs',
    `No CSDB folders${purpose}. Pass "csdbDirs" or set ${ENV.csdbDirs}.` +
      (missing.length > 0
        ? ` These folders do not exist or are not folders: ${missing.join(', ')}`
        : ''),
  );
}

/** データモジュールの入力（パスか XML 文字列）を XML 文字列にする。`pathArg` は誤りのときに返す引数の名前 */
export function loadXml(
  input: { path?: string; xml?: string },
  maxBytes: number,
  pathArg = 'path',
): string {
  // path は、許可したフォルダー（S1000D_ALLOWED_DIRS）の外なら、有無も確かめずに断る。xml と一緒に渡されたときも
  // 確かめる（writer は path へ書き戻すため）
  if (input.path !== undefined && input.path.trim() !== '') assertPathAllowed(input.path, pathArg);
  if (input.xml !== undefined && input.xml.trim() !== '') {
    if (Buffer.byteLength(input.xml, 'utf8') > maxBytes)
      throw new ToolInputError('input-error', '/xml', `Inline XML exceeds ${maxBytes} bytes`);
    return input.xml;
  }
  if (input.path !== undefined && input.path.trim() !== '') {
    if (!existsSync(input.path))
      throw new ToolInputError('file-not-found', `/${pathArg}`, `File not found: ${input.path}`);
    return readFileSync(input.path, 'utf8');
  }
  throw new ToolInputError(
    'input-error',
    `/${pathArg}`,
    `Either "${pathArg}" or "xml" is required`,
  );
}

/** `path` か DMC（`dmc`）か PMC（`pmc`）の指定から XML を読む。DMC / PMC は CSDB から探す */
export function loadObject(
  args: { path?: string; xml?: string; dmc?: string; pmc?: string },
  options: ContextOptions,
  maxBytes: number,
): { xml: string; path?: string } {
  if (args.path || args.xml) return { xml: loadXml(args, maxBytes), path: args.path };
  const index = csdbIndex(options);
  if (args.dmc) {
    const dmc = parseDmc(args.dmc);
    if (!dmc.ok)
      throw new ToolInputError('input-error', '/dmc', `"dmc" is not a DMC: ${dmc.error}`);
    if (!index) throw noCsdbError(options, ` to search for ${args.dmc}`);
    const found = index.findDataModules(dmc.value)[0];
    if (!found)
      throw new ToolInputError(
        'not-found',
        '/dmc',
        `Data module ${args.dmc} was not found in: ${csdbSearchDirs(options).join(', ')}`,
      );
    return { xml: index.read(found), path: found.path };
  }
  if (args.pmc) {
    const pmc = parsePmc(args.pmc);
    if (!pmc.ok)
      throw new ToolInputError('input-error', '/pmc', `"pmc" is not a PMC: ${pmc.error}`);
    if (!index) throw noCsdbError(options, ` to search for ${args.pmc}`);
    const found = index.findPublicationModules(pmc.value)[0];
    if (!found)
      throw new ToolInputError(
        'not-found',
        '/pmc',
        `Publication module ${args.pmc} was not found in: ${csdbSearchDirs(options).join(', ')}`,
      );
    return { xml: index.read(found), path: found.path };
  }
  throw new ToolInputError('input-error', '/', 'One of "path", "xml", "dmc" or "pmc" is required');
}

/** CSDB の DM を DMC で読む（無ければ undefined） */
export function readDmByCode(
  index: CsdbIndex | undefined,
  dmCode: DmCode,
): { path: string; xml: string } | undefined {
  const found = index?.findDataModules(dmCode)[0];
  if (!found || !index) return undefined;
  return { path: found.path, xml: index.read(found) };
}

/**
 * 索引のオブジェクトを、応答に載せた `path` から読み直す（参照の解決結果など、CsdbObject を手放した後に使う）。
 * 索引に無い path は、これまでどおりファイルとして読む
 */
export function readObjectText(index: CsdbIndex | undefined, path: string): string {
  const obj = index?.objects.find((o) => o.path === path);
  return obj && index ? index.read(obj) : readFileSync(path, 'utf8');
}

/** CSDB の中の「適用性リポジトリ」（applic/@applicIdentValue を持つ DM）を集めて、applicIdentValue → applic の表にする */
// 索引が作り直されたら古い索引の分は捨てられるよう WeakMap にする
const repositoryCache = new WeakMap<CsdbIndex, Map<string, ApplicStatement>>();
export function applicRepository(index: CsdbIndex | undefined): Map<string, ApplicStatement> {
  if (!index) return new Map();
  let repo = repositoryCache.get(index);
  if (repo) return repo;
  const statements: ApplicStatement[] = [];
  for (const o of index.objects.filter((x: CsdbObject) => x.kind === 'dm')) {
    let xml: string;
    try {
      xml = index.read(o);
    } catch {
      continue;
    }
    if (!xml.includes('applicIdentValue')) continue;
    try {
      statements.push(
        ...readApplicStatements(defaultXmlEngine.parse(xml).document).filter(
          (s) => s.applicIdentValue,
        ),
      );
    } catch {
      // 読めない DM は無視する
    }
  }
  repo = buildApplicRepository(statements);
  repositoryCache.set(index, repo);
  return repo;
}
