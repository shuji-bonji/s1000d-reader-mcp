/**
 * ツール定義（入力スキーマ）。実装は handlers.ts。
 * すべてのツールは additionalProperties: false を持ち、未知の引数は SDK の入力検証で弾かれる。
 */
import type { JsonSchemaType, Tool } from '@modelcontextprotocol/server';

export type ToolDefinition = Omit<Tool, 'inputSchema'> & { inputSchema: JsonSchemaType };

/**
 * 0.26.0 で廃止した引数。スキーマに残すのは、渡されたときに SDK の入力検証ではなく "argument-removed" で、
 * 代わりの設定を返すため（server.ts）
 */
const csdbDirsParam = {
  deprecated: true,
  description:
    'REMOVED in 0.26.0 — do not pass. The CSDB is set when the server starts (S1000D_CSDB_DIR or "csdbDirs" in ~/.config/s1000d-stack/config.json); passing this returns the error "argument-removed".',
} as const;
const pathParam = {
  type: 'string',
  description:
    'File path of the document: absolute, or relative to a CSDB folder or an input folder (S1000D_INPUT_DIRS). It must be inside one of them.',
} as const;
const xmlParam = {
  type: 'string',
  description: 'The document as an XML string (alternative to path; max 5 MB).',
} as const;
const dmcParam = {
  type: 'string',
  description:
    'DMC of the data module to read from the CSDB (e.g. "S1000DBIKE-AAA-D00-00-00-00AA-041A-A"; "DMC-" prefix optional). Alternative to path/xml.',
} as const;
const productParam = {
  type: 'object',
  description:
    'The product to evaluate applicability for. attributes: ACT productAttribute id → value (e.g. {"model": "Brook trekker", "version": "Mk9"}); conditions: CCT cond id → value. Omit to get "undetermined" with display texts only. Use describe_applicability to learn the available ids and values.',
  properties: {
    attributes: { type: 'object', additionalProperties: { type: 'string' } },
    conditions: { type: 'object', additionalProperties: { type: 'string' } },
  },
  additionalProperties: false,
} as const;
const verifyParam = {
  type: 'string',
  enum: ['schema', 'full', 'none'],
  description:
    'How much to verify before reading: "schema" (default) runs XSD validation only; "full" also checks BREX along the brexDmRef chain and resolves references; "none" skips verification (reported as not-run).',
  default: 'schema',
} as const;

export const tools: ToolDefinition[] = [
  {
    name: 'list_data_modules',
    annotations: { readOnlyHint: true, openWorldHint: false },
    description:
      'List the CSDB objects (data modules by default; optionally publication modules, DML, DDN, IMF, UPF, ICN) in the CSDB folders with DMC parts, techName/infoName, issue, language, schema name (descript/proced/…), S1000D issue and applicability display text. A DML or DDN row also carries its code, issue date, entry/item count and a reconciliation summary against the CSDB (found / issue-mismatch / not-found / not-checked; for a DML also how many DMs and PMs it does not list). Filter by modelIdentCode, systemCode, infoCode, schemaName or title text. Paged with offset/limit.',
    inputSchema: {
      type: 'object',
      properties: {
        csdbDirs: csdbDirsParam,
        include: {
          type: 'array',
          items: { type: 'string', enum: ['dm', 'dme', 'pm', 'dml', 'ddn', 'imf', 'upf', 'icn'] },
          description: 'Object kinds to list (default: dm).',
        },
        filter: {
          type: 'object',
          properties: {
            modelIdentCode: { type: 'string' },
            systemCode: { type: 'string' },
            infoCode: {
              type: 'string',
              description: 'e.g. "040" (description), "520" (procedure), "022" (BREX), "00W" (ACT)',
            },
            schemaName: {
              type: 'string',
              description: 'descript / proced / process / fault / pm / brex / …',
            },
            text: {
              type: 'string',
              description: 'Case-insensitive text to find in techName or infoName.',
            },
          },
          additionalProperties: false,
        },
        offset: {
          type: 'number',
          description: 'Index of the first object (default 0).',
          default: 0,
        },
        limit: {
          type: 'number',
          description: 'Objects per call (default 100, max 1000).',
          default: 100,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'read_data_module',
    annotations: { readOnlyHint: true, openWorldHint: false },
    description:
      'Read one data module as structure, not XML: identification and status (DMC, issue, language, title, BREX ref, QA, DM-level applicability), the body as a tree of blocks (sections, paragraphs, lists, tables, figures with ICN, warnings/cautions/notes, numbered steps, requirements; processes and fault isolation too), the reference list at the head of the content when the data module has one (content.refs: targets and the titles written there), the references it makes, ALWAYS a "verification" status (XSD by default) and ALWAYS "securityClassification" (the data module\'s value and the values carried by elements in the body, uninterpreted) at the top of the response. section "outline" returns a summary (headings, step numbers, first sentence, size of each subtree) for deciding what to read. Applicability of each block is evaluated for the given product (applicable / notApplicable / undetermined); without a product, only display texts are returned — assert expressions are never returned.',
    inputSchema: {
      type: 'object',
      properties: {
        path: pathParam,
        xml: xmlParam,
        dmc: dmcParam,
        csdbDirs: csdbDirsParam,
        product: productParam,
        section: {
          type: 'string',
          enum: ['identAndStatus', 'content', 'all', 'outline'],
          description:
            'Which part to return (default all). "outline" returns only headings, step numbers, the first sentence and the size (nodes / chars / admonitions) of each subtree — call it first on a large data module to decide what to read.',
          default: 'all',
        },
        includeLocation: {
          type: 'boolean',
          description:
            'Add "location" (path, line, column) to every node of the body or the outline (default false). Pass true when you are going to edit the data module with s1000d-writer-mcp edit_data_module: its "at" and "to" take location.path as returned here. With section "content" or "all", a step also gets "textLocations": the locations of the paragraphs joined into its "text", in order. The outline has no textLocations.',
        },
        outlineDepth: {
          type: 'integer',
          description:
            'With section "outline": how many levels of headings / steps to return (default: all levels).',
        },
        verify: verifyParam,
        omitNotApplicable: {
          type: 'boolean',
          description:
            'Drop blocks that are notApplicable for the given product (default false: keep them, marked). The number dropped is reported.',
          default: false,
        },
        maxNodes: {
          type: 'number',
          description: 'Cap on body nodes returned (default 5000).',
          default: 5000,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'read_publication_module',
    annotations: { readOnlyHint: true, openWorldHint: false },
    description:
      'Read a publication module (PMC) as a table of contents: the pmEntry tree with titles, and for each dmRef/pmRef the resolved target (file, techName/infoName, issue) from the CSDB. Also returns the PM identification and a verification status.',
    inputSchema: {
      type: 'object',
      properties: {
        path: pathParam,
        xml: xmlParam,
        pmc: {
          type: 'string',
          description:
            'PMC to read from the CSDB (e.g. "S1000DBIKE-B6865-EPWG1-00"; "PMC-" prefix optional). Alternative to path/xml.',
        },
        csdbDirs: csdbDirsParam,
        verify: verifyParam,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'resolve_reference',
    annotations: { readOnlyHint: true, openWorldHint: false },
    description:
      'Resolve one reference to a CSDB object: a DMC, a PMC, or an ICN (file name or entity name). Returns the file path(s), issue(s) and title. For an ICN, pass "fromPath" of the data module whose DOCTYPE declares the entity to get the declared file and notation.',
    inputSchema: {
      type: 'object',
      properties: {
        dmc: { type: 'string', description: 'DMC to resolve.' },
        pmc: { type: 'string', description: 'PMC to resolve.' },
        icn: { type: 'string', description: 'ICN (entity name or file name) to resolve.' },
        fromPath: {
          type: 'string',
          description:
            'Data module whose DOCTYPE declares the ICN entity (optional). Absolute, or relative to a CSDB folder or an input folder; it must be inside one of them.',
        },
        csdbDirs: csdbDirsParam,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'describe_applicability',
    annotations: { readOnlyHint: true, openWorldHint: false },
    description:
      'Describe the applicability vocabulary of a data module so a product can be chosen: the ACT product attributes (ids, names, enumerations/patterns, which one identifies the product), the CCT condition types and conditions, the PCT products (ready-made product values), the applic statements in the data module (ids and display texts), and which attributes used by the statements have no value in the PCT. Nothing is evaluated here; pass the chosen values as "product" to read_data_module.',
    inputSchema: {
      type: 'object',
      properties: {
        path: pathParam,
        xml: xmlParam,
        dmc: dmcParam,
        csdbDirs: csdbDirsParam,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'read_icn_metadata',
    annotations: { readOnlyHint: true, openWorldHint: false },
    description:
      'Read an ICN metadata file (IMF, icnmetadata.xsd): ICN, issue, title, keywords, security, source/originator and other status items as a flat list, plus the related ICN files found in the CSDB.',
    inputSchema: {
      type: 'object',
      properties: {
        path: pathParam,
        xml: xmlParam,
        icn: {
          type: 'string',
          description:
            'ICN whose IMF to read from the CSDB (e.g. "C0419-S1000D0360-001-01" or "ICN-C0419-…").',
        },
        csdbDirs: csdbDirsParam,
      },
      additionalProperties: false,
    },
  },
  {
    name: 'list_inputs',
    annotations: { readOnlyHint: true, openWorldHint: false },
    description:
      'List the files in the input folders (S1000D_INPUT_DIRS or "inputDirs" in the config file; read only): drafts, manuals (JSON), assets and copies of data modules kept outside the CSDB. Each file has "path" (relative to its input folder, "/" separated) and "argument", the value to pass as path / manualPath / fromPath and so on (an absolute path when the same relative path is also in another folder). Only the input folders are listed; the CSDB is listed by list_data_modules. Hidden names, node_modules and symbolic links are not listed. Filter with under (a subfolder), extensions and match (text in the file name). Depth (maxDepth, default 5, max 20) and the number of entries looked at are limited; dirsBeyondMaxDepth and entryLimitReached say when the list is not complete. Paged with offset/limit.',
    inputSchema: {
      type: 'object',
      properties: {
        under: {
          type: 'string',
          description:
            'List only this folder of each input folder, relative to it (e.g. "dm" or "2026-12-12"). Absolute paths and paths that leave the input folder are refused.',
        },
        extensions: {
          type: 'array',
          items: { type: 'string' },
          description: 'File extensions to keep, case-insensitive (e.g. [".xml", ".json"]).',
        },
        match: {
          type: 'string',
          description: 'Case-insensitive text the file name must contain.',
        },
        maxDepth: {
          type: 'number',
          description:
            'How many folder levels to go down (0: only the top of each folder; default 5, max 20).',
          default: 5,
        },
        offset: {
          type: 'number',
          description: 'Index of the first file (default 0).',
          default: 0,
        },
        limit: {
          type: 'number',
          description: 'Files per call (default 200, max 1000).',
          default: 200,
        },
      },
      additionalProperties: false,
    },
  },
];
