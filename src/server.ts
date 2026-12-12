/**
 * s1000d-reader-mcp の組み立て。index.ts は起動だけを担い、テストからはこの関数を直接叩く。
 */
import { McpServer, fromJsonSchema } from '@modelcontextprotocol/server';
import {
  CSDB_DIRS_ARGUMENT_REMOVED,
  LOCATIONS_INSTRUCTIONS,
  LocationError,
  locationsInstructionsPrefix,
  rejectRemovedArguments,
  brexIssueNotes,
  schemaIssueNotes,
  type VerificationStatus,
} from '@shuji-bonji/s1000d-core';
import { ENV, PACKAGE_INFO, SERVER_INFO, specDir } from './config.js';
import { tools } from './tools/definitions.js';
import { toolHandlers } from './tools/handlers.js';
import { ToolInputError } from './errors.js';

/**
 * `initialize` の応答としてクライアントへ返す説明。README やツール説明より早く読まれる。
 *
 * 潰したい誤解:
 * 1. 読めた本文がそのまま信用できると読まれること。verification を見て、XSD 未検証なら構造の読み取りも疑う。
 * 2. 適用性の式を LLM が解釈できると読まれること。判定はサーバーが行い、assert の中身は返さない（D-18）。
 * 3. 「undetermined」を「当てはまらない」と読まれること。製品の値が足りないだけ。describe_applicability で補う。
 * 4. BREX の違反や XSD の違反の中身がここで分かると読まれること。それは verify-mcp / brex-mcp。
 */
const INSTRUCTIONS = `This server READS S1000D data modules and publication modules as structure (sections, paragraphs, lists, tables, figures with ICN, warnings/cautions/notes, numbered steps, requirements, process flows, fault isolation questions, PM tables of contents) and EVALUATES applicability for a product. Every response carries "verification" (VerificationStatus): schema (valid / invalid / schema-not-found / not-run), brex and references ("not-run" unless verify="full"), and every read_data_module / read_publication_module response starts with "securityClassification" (the document's value and the values carried by elements in the body, as written — decide how to handle the content before quoting it; the server does not interpret the values).

It does NOT do the following:
- It does not return applicability expressions (assert/evaluate). The server evaluates them for the "product" you pass and returns applicable / notApplicable / undetermined with the human-readable displayText. "undetermined" means the product lacks a needed value (see reason) or no product was given — it is not "does not apply". Call describe_applicability to learn the attribute ids and values (ACT/CCT/PCT) and the values the PCT leaves unassigned.
- It does not decide S1000D conformance and does not list BREX or XSD errors in detail; use s1000d-verify-mcp for that and s1000d-brex-mcp to explain BREX rules.
- It does not summarize or translate. It keeps headings, step numbers, admonition levels and references ([→ DMC title] inline and in refs) so you can.
- It does not ship any S1000D specification, XSD or sample. XSD validation needs ${ENV.specDir} (the extracted S1000D distribution) or {"specDir": "/absolute/path"} in ~/.config/s1000d-stack/config.json (for hosts that do not pass environment variables to plugins); the CSDB is found via ${ENV.csdbDirs} or "csdbDirs" in that config file; folders that do not exist are skipped and listed in _notes.

Reading results: if verification.schema is schema-not-found or invalid, the structure may be misread — say so. A document is validated only against the XSD of its own S1000D issue. When only the schemas of another issue are present, verification.schema is schema-not-found with missingIssue {"needed", "found"}: the document is still read, but tell the user that the distribution of the "needed" issue is missing and give the steps in _notes; do not say the document was validated. Elements the reader does not know are kept as kind "unknown" with their text and counted in content.unknownElements. Elements and attributes the reader knows but does not read (behavior, pubMedia, the second identNumber of an lru and so on) are counted in content.notReadElements: when it is not empty, the data module holds content that is not in the response — say so. Data module kinds other than descript / proced / process / fault / pm return structured: false with identAndStatus only (and content.changeMarks).

Change marking: identAndStatus.reasonForUpdates lists the reasons for update (id, updateReasonType, updateHighlight, paragraphs) as written. A node or a reference whose element carries changeType / changeMark / reasonForUpdateRefIds has them in "change". content.changeMarks lists every element of the data module that carries one of the three attributes, and every changeInline, with its path — including elements that are not nodes (a title, a table row, a paragraph joined into the text of a step) and elements of data modules that are not structured. The values are returned as written; the server does not say what was changed or whether the marking follows the specification. References to the specification (modelIdentCode "S1000D") are not listed as unresolved.

Finding files: list_inputs lists the files in the input folders (read only) with the value to pass as path; list_data_modules lists the CSDB. Use these instead of guessing a path. list_inputs never shows what is outside the input folders.

Costly options: read_data_module with verify="full" runs BREX checks (about 0.1 s per data module). list_data_modules reads every file for titles; narrow with filter.

Budget: on a large data module call read_data_module with section "outline" first. It returns headings, step numbers, the first sentence of each and the size of each subtree (nodes / chars / warnings), without the body or the references; content.size says how big the full body is. Then read section "content" (optionally with maxNodes) once you know what you need.

An input the server cannot use comes back as {"error": {"code": "...", "path": "/path", "detail": "..."}} (not as a tool failure), in the same shape as s1000d-writer-mcp. code is "file-not-found" (the file at that argument does not exist), "no-csdb" (no CSDB folder is set; tell the user to set it), "not-found" (the DMC, PMC or ICN is not in the CSDB) or "input-error" (the argument is malformed or missing). path names the argument to fix. Fix it and call again.

${LOCATIONS_INSTRUCTIONS}

Every response ends with "_server": {"name", "version", "core"}: the package name and version of the server that answered, and the version of @shuji-bonji/s1000d-core it has loaded. They describe the running process, not what is installed on disk. If they differ from the versions you expect (for example, a version published after the host was started), the host is still running an older process and must be restarted.`;

/**
 * 応答の本文を JSON の文字列にする。最後の項目に、答えたサーバーの名前と版、読み込んだ core の版を足す（D-38）。
 * 成功・想定内の失敗・想定外の失敗のすべての応答がここを通る。
 */
function responseText(body: unknown): string {
  const obj =
    body && typeof body === 'object' && !Array.isArray(body)
      ? (body as Record<string, unknown>)
      : { result: body };
  return JSON.stringify({ ...withSchemaIssueNotes(obj), _server: SERVER_INFO }, null, 2);
}

/**
 * 応答に `verification` があり、文書の版と XSD の版に食い違いがある（または比べられなかった）とき、
 * `_notes` の先頭に注記を足す（shuji-bonji/s1000d-stack#33）。どのツールの応答も同じ文になるよう、ここで足す。
 * `verification` は、検証状態の全体（`schema` を持つ）か、XSD の状態だけ（read_icn_metadata）のどちらか
 */
function withSchemaIssueNotes(obj: Record<string, unknown>): Record<string, unknown> {
  const v = obj.verification as VerificationStatus | VerificationStatus['schema'] | undefined;
  if (!v || typeof v !== 'object') return obj;
  const schema = 'schema' in v ? v.schema : v;
  if (!schema || typeof schema !== 'object' || !('state' in schema)) return obj;
  // 既定 BREX にかかわる注記（#34）は、検証状態の全体があるときだけ足す
  const brex = 'schema' in v && 'brex' in v ? v.brex : undefined;
  const notes = [
    ...schemaIssueNotes(schema, specDir()),
    ...(brex && typeof brex === 'object' && Array.isArray(brex.unresolved)
      ? brexIssueNotes(brex)
      : []),
  ];
  if (notes.length === 0) return obj;
  const existing = Array.isArray(obj._notes) ? (obj._notes as unknown[]) : [];
  return { ...obj, _notes: [...notes, ...existing] };
}

export function buildServer(): McpServer {
  const server = new McpServer(
    { name: PACKAGE_INFO.name, version: PACKAGE_INFO.version },
    // 場所が未設定なら、先頭に IMPORTANT — NOT CONFIGURED を置く（接続ごとに設定を読み直す）
    { instructions: locationsInstructionsPrefix() + INSTRUCTIONS },
  );
  for (const tool of tools) {
    const handler = toolHandlers[tool.name];
    if (!handler) throw new Error(`No handler registered for tool: ${tool.name}`);
    server.registerTool(
      tool.name,
      {
        description: tool.description,
        annotations: tool.annotations,
        inputSchema: fromJsonSchema<Record<string, unknown>>(tool.inputSchema),
      },
      async (args) => {
        try {
          // 0.26.0 で廃止した引数は、黙って無視せずに断る（別の CSDB を読んだと気づかれないため）
          rejectRemovedArguments(args as Record<string, unknown>, {
            csdbDirs: CSDB_DIRS_ARGUMENT_REMOVED,
          });
          const result = await handler(args as Record<string, unknown>);
          return { content: [{ type: 'text' as const, text: responseText(result) }] };
        } catch (error) {
          // 呼び出し側が直せる、想定内の失敗は isError にせず、writer と同じ形で返す
          // ツールの引数のパスが、設定した場所の外・未設定・廃止した引数。読み書きする前に断っている
          if (error instanceof LocationError) {
            const body = {
              error: {
                code: error.code,
                path: `/${error.argument}`,
                detail: error.detail,
                ...error.extra,
              },
            };
            return { content: [{ type: 'text' as const, text: responseText(body) }] };
          }
          if (error instanceof ToolInputError) {
            const body = { error: { code: error.code, path: error.path, detail: error.detail } };
            return { content: [{ type: 'text' as const, text: responseText(body) }] };
          }
          const message = error instanceof Error ? error.message : String(error);
          return {
            content: [{ type: 'text' as const, text: responseText({ error: message }) }],
            isError: true,
          };
        }
      },
    );
  }
  return server;
}
