# @shuji-bonji/s1000d-reader-mcp

[English](./README.md) | **日本語**

S1000D® のデータモジュールとパブリケーションモジュールを、LLM が XML ではなく構造として読むための MCP サーバーです。見出しの階層、番号付きの手順、警告・注意・注記、図（ICN）、表、参照先の題名を保ったまま返し、どの製品に当てはまるか（適用性）はサーバーが判定して結果だけを渡します。すべての応答に「どこまで検証済みか」（`verification`）が付きます。

> [!IMPORTANT]
> このサーバーは ASD（Aerospace, Security and Defence Industries Association of Europe）とは無関係の個人プロジェクトです。S1000D® は ASD の登録商標です。
> S1000D の仕様書・XML スキーマ・公式サンプルは、利用条件により再配布できないため、このパッケージには含まれていません。XSD 検証を行うには、利用者ご自身で [s1000d.org](https://s1000d.org/) から配布物を入手し、展開したフォルダーを環境変数 `S1000D_SPEC_DIR` で指定してください。

## できること

| ツール | 内容 |
|---|---|
| `list_data_modules` | CSDB の中のデータモジュール（指定すれば PM・DML・DDN・IMF・UPF も）を、DMC・題名・版・言語・スキーマ名・適用性の表示文付きで一覧にします。モデル識別コード・システムコード・情報コード・スキーマ名・題名の文字で絞れます。DML・DDN の行には、コード・発行日・行数（納入物の件数）と、CSDB との照合の集計（`found` / `issue-mismatch` / `not-found` / `not-checked`。DML では載っていない DM・PM の数も）が付きます。行ごとの結果は `s1000d-verify-mcp` の `reconcile_dml` が返します |
| `read_data_module` | データモジュール 1 件を構造で読みます。識別・状態部、本文の木（節・段落・リスト・表・図・警告・番号付き手順・要件、プロセスの分岐、故障探求の問いと答え）、参照（題名付き）、検証状態。`product` を渡すとブロックごとに applicable / notApplicable / undetermined を付けます。`section: "outline"` にすると、見出し・手順の番号・最初の 1 文と部分木の大きさ（節点数・文字数・警告の数）だけを返すので、大きなデータモジュールはまずこれで当たりを付けてから本文を読めます。`includeLocation: true` を渡すと、各節点に `location`（`path`・`line`・`column`）が付きます（s1000d-writer-mcp の `edit_data_module` に渡す場所）。`section` が `content`・`all` のときは、手順の節点に、`text` にまとめた段落ごとの場所（`textLocations`）も付きます（概要には付きません）。更新の理由（`identAndStatus.reasonForUpdates`）と変更の印（節点・参照の `change`、データモジュール全体の一覧 `content.changeMarks`）は、書かれた値のまま返します |
| `read_publication_module` | パブリケーションモジュールを目次として読みます。`pmEntry` の木と、各 `dmRef` / `pmRef` の解決先（ファイル・題名・版） |
| `resolve_reference` | DMC・PMC・ICN を CSDB のファイルに解決します。ICN は参照元 DM の DOCTYPE 宣言（ファイル名と NOTATION）も返します |
| `describe_applicability` | 適用性の語彙を返します。ACT の製品属性（id・名前・列挙・識別子）、CCT の条件、PCT の製品（そのまま `product` に使える値）、DM の `applic` 文（id と表示文）、PCT が値を割り当てていない属性。ここでは何も判定しません |
| `read_icn_metadata` | ICN メタデータファイル（IMF）を読みます。ICN・版・題名・キーワード・機密区分と、状態部の項目の一覧 |
| `list_inputs` | 入力の置き場所（`S1000D_INPUT_DIRS`。読むだけ）のファイルを、引数に渡す値付きで一覧します。サブフォルダー・拡張子・名前で絞れ、深さと件数に上限があります。ドットで始まる名前・`node_modules`・シンボリックリンクは除きます |

### 適用性の読み方

| 状態 | 意味 |
|---|---|
| `applicable` | 渡した製品に当てはまる |
| `notApplicable` | 当てはまらない。`omitNotApplicable: true` で本文から省ける |
| `undetermined` | 判定できない。`reason` に理由（製品に無い属性の名前、`product` 未指定、適用性リポジトリに無い `applicIdentValue`）。「当てはまらない」ではない |

`assert` / `evaluate` の式は返しません。必要な属性と値は `describe_applicability` で調べ、`product` に `{ "attributes": { "model": "…" }, "conditions": { … } }` の形で渡します。

### 検証状態（`verification`）

既定では XSD 検証だけを行います（`verify: "schema"`）。`verify: "full"` で BREX の連鎖への照合と参照の解決も行い、`verify: "none"` で省きます。省いた工程は `not-run`、XSD が見つからなければ `schema-not-found` と明記され、どちらも `valid` ではありません。XSD に違反した文書は要素の位置が仕様と違う可能性があるため、本文の読み取りも疑ってください。

検証に使う XSD は、文書の版（`xsi:noNamespaceSchemaLocation` の `S1000D_<版>`）と同じ版のものだけです。別の版の XSD しか無いときは、文書を読んだうえで `schema-not-found` を返し、`verification.schema.missingIssue`（例: `{ "needed": "4.0", "found": ["7"] }`）で足りない版を、`_notes` で配布物を入手して `S1000D_SPEC_DIR` の下に置くまでの操作を伝えます。

### 機密区分（`securityClassification`）と大きさ（`size`）

`read_data_module` と `read_publication_module` の応答は、先頭に必ず `securityClassification` を持ちます。`dataModule`（識別・状態部の値）と `inContent`（本文の要素に付いた値ごとの数）で、値の意味はサーバーでは解釈しません（S1000D は値の意味をプロジェクトに委ねています）。エージェントは本文を引用する前にこれを見て扱いを決められます。本文には `size`（節点数・文字数・種類ごとの数・警告の数）が付くので、読む量の見当を付けられます。

## できないこと

> [!WARNING]
> - **要約・翻訳はしません。** 要約に要る材料（見出し、手順の番号、警告の種類、参照先）を落とさずに返すのが仕事です。
> - **S1000D への準拠は判定しません。** XSD・BREX の違反の中身は `s1000d-verify-mcp`、BREX のルールの説明は `s1000d-brex-mcp` で読んでください。
> - 本文を構造化しているのは `descript` / `proced` / `process` / `fault` / `pm` の 5 種です。他の種類は `content.structured: false` で、識別・状態部だけを返します。知らない要素は `kind: "unknown"` として文だけを残し、`content.unknownElements` に数えます。あることは分かっていても中身を読んでいない要素・属性（`behavior`・`pubMedia` など）は、`content.notReadElements` に数えます。空でないときは、応答に入っていない内容がその DM にあります。

## 設定

| 環境変数 | 内容 |
|---|---|
| `S1000D_SPEC_DIR` | 利用者が入手した S1000D の配布物を展開したフォルダー。XSD（`xml_schema_flat/`）と既定 BREX をこの下から探します。データ辞書の中にある XSD の写しは使いません |
| `S1000D_CSDB_DIR` | プロジェクトのデータモジュールが置かれたフォルダー。`:`（Windows は `;`）区切りで複数指定できます。DMC での読み取り、参照先、ACT・CCT・PCT、適用性リポジトリをここから探します |
| `S1000D_INPUT_DIRS` | 入力の置き場所。CSDB の外で、ツールに読ませてよいファイルを置くフォルダー（`path`・`fromPath`）。読むだけです。`:`（Windows は `;`）で区切って複数指定できます。設定ファイルの `inputDirs` でも指定できます |
| `S1000D_HTTP_TOKEN` | `--http` で起動したときに求めるトークン（16 文字以上）。設定すると、MCP のエンドポイントへの要求に `Authorization: Bearer <トークン>` を求めます。`--host` をループバック以外にするときは必須です |

フォルダーを渡すツールの引数はありません。CSDB と入力の置き場所は、ここ（か設定ファイル）だけで決まります。0.26.0 以降、`csdbDirs` を渡すと `argument-removed` を返します。パスの引数（`path`・`fromPath`）は、絶対パスか、入力の置き場所・CSDB を基準にした相対パス（例 `dm/DMC-….XML`）で渡し、そのどちらかの中に限ります。どちらも設定していないときは、パスを伴う呼び出しを `locations-not-set` で断り、起動時と instructions の先頭で知らせます（`xml` で渡す呼び出しは動きます）。存在しない CSDB のフォルダーは使わず、応答の `_notes` で知らせます。入力の置き場所のファイルは、s1000d-reader-mcp（0.27.0 以降）の `list_inputs` で一覧でき、引数に渡す値も返します。reader が無いときは、LLM は利用者が伝えたパスや、マニュアルに書かれたパスを使います。

### 誤りの返し方

呼び出し側が引数を直せば済む誤りは、ツールの失敗（`isError`）にせず、s1000d-writer-mcp と同じ形で返します。

```json
{ "error": { "code": "file-not-found", "path": "/path", "detail": "File not found: /path/to/DMC-….XML" } }
```

| `code` | 起きること |
|---|---|
| `file-not-found` | 引数のパスにファイルが無い |
| `no-csdb` | CSDB のフォルダーが 1 つも無い（`S1000D_CSDB_DIR` か設定ファイルの `csdbDirs` を設定する） |
| `locations-not-set` / `outside-locations` / `ambiguous-path` | パスの引数を使えない。場所が未設定 / CSDB と入力の置き場所の外 / 相対パスが 2 か所以上で見つかった（`candidates`） |
| `argument-removed` | 廃止した引数（`csdbDirs`）を渡した |
| `not-found` | 指定した DMC・PMC・ICN が CSDB に無い |
| `input-error` | 引数の形が違う、または必要な引数が無い |

`path` は直す引数の場所（`/path`、`/fromPath` など）です。ファイルのパスではありません。

### 設定ファイル（Claude Desktop の plugin など、環境変数が渡らないとき）

`S1000D_SPEC_DIR` / `S1000D_CSDB_DIR` が無いときは、設定ファイル `~/.config/s1000d-stack/config.json`（`XDG_CONFIG_HOME` があればその下、`S1000D_CONFIG` で場所を変更可）を読みます。Claude Desktop は、plugin で入れたサーバーに環境変数を渡さず、plugin の `env` に書いた `${VAR}` も置き換えません。plugin で入れたときは、こちらに書いてください。

```json
{
  "specDir": "/path/to/s1000d/issue-7",
  "csdbDirs": ["/path/to/your/csdb"]
}
```

環境変数があれば、そちらが優先します。`~/` で始まるパスも使えます。設定ファイルは呼び出しのたびに読み直すので、書き換えたあとにサーバーを再起動する必要はありません。

#### 読み書きする場所（`csdbDirs`・`inputDirs`）

場所は目的ごとに、起動時の設定（環境変数か設定ファイル）で決めます。ツールの引数では渡しません。

```json
{
  "specDir": "/path/to/s1000d/issue-7",
  "csdbDirs": ["/path/to/project/csdb"],
  "inputDirs": ["/path/to/project/input"]
}
```

| 場所 | 環境変数 | 設定ファイル | 使い道 |
|---|---|---|---|
| CSDB | `S1000D_CSDB_DIR` | `csdbDirs` | 読み書き。1 件目が writer の書き込み先 |
| 入力の置き場所 | `S1000D_INPUT_DIRS` | `inputDirs` | 読むだけ。CSDB の外に置いた下書き・マニュアル・素材・DM の写しなど |
| レポートの出力先 | `S1000D_REPORT_DIR` | `reportDir` | s1000d-verify-mcp の `verify_csdb` のレポート（`reportFile` はこの中のファイル名。サブフォルダーはサーバーが作る） |

- パスの引数は、シンボリックリンクを解いた実際の場所で比べます。CSDB と入力の置き場所の外は、読みも書きもせず（`outside-locations`）、ファイルの有無も知らせません。名前の前半だけが同じ隣のフォルダーは外です。
- 相対パスは、入力の置き場所、次に CSDB を基準に解きます。2 か所以上で見つかったときは `ambiguous-path`（`candidates` 付き）で断ります。絶対パスで渡してください。
- CSDB も入力の置き場所も設定していないときは、パスを伴う呼び出しをすべて断ります（`locations-not-set`）。これまでの「`allowedDirs` を書かなければ制限しない」動きは無くなりました。
- `S1000D_ALLOWED_DIRS` と `allowedDirs` は読みません。残っていると、起動時と instructions で知らせます。消して、上の場所を設定してください。
- 設定ファイルの相対パスは、設定ファイルのあるフォルダーを基準に解きます。設定ファイルは呼び出しのたびに読み直します。起動時の告知を見直すときは、クライアントを起動し直してください。

### Claude Desktop / Claude Code の設定例

```json
{
  "mcpServers": {
    "s1000d-reader": {
      "command": "npx",
      "args": ["-y", "@shuji-bonji/s1000d-reader-mcp"],
      "env": {
        "S1000D_SPEC_DIR": "/path/to/s1000d/issue-7",
        "S1000D_CSDB_DIR": "/path/to/your/csdb"
      }
    }
  }
}
```

### HTTP で起動する（製品への組み込み）

既定は stdio です。`--http` を付けると Streamable HTTP で起動し、CSDB 製品のサーバーや Web アプリから HTTP で呼べます（段階 2.5 の組み込み基盤）。

```sh
npx -y @shuji-bonji/s1000d-reader-mcp --http                      # http://127.0.0.1:3000/mcp
npx -y @shuji-bonji/s1000d-reader-mcp --http --port 3101 --path /reader
```

| 引数 | 既定 | 内容 |
|---|---|---|
| `--host` | `127.0.0.1` | 束縛するアドレス |
| `--port` | `3000` | ポート。`0` で空いているポート |
| `--path` | `/mcp` | MCP のエンドポイントのパス。`GET /healthz` は名前と版を返します |
| `--allowed-host` | （下記） | `Host` ヘッダーに許すホスト名。カンマ区切りか複数回 |
| `--allowed-origin` | （下記） | `Origin` ヘッダーに許すホスト名 |

`--host` が loopback（`127.0.0.1` / `::1` / `localhost`）のときは、`Host` と `Origin` を localhost 系に限ります（DNS rebinding 対策）。それ以外のアドレスに束縛したときは検査しないので、製品側のリバースプロキシや認証の後ろに置いてください。認証・権限・マルチテナントはこのサーバーでは持ちません。環境変数と設定ファイルの扱いは stdio と同じです。

`--host` をループバック以外（`0.0.0.0` など）にするときは、環境変数 `S1000D_HTTP_TOKEN` が必須です。無ければ起動しません。トークンを設定すると、束縛するアドレスによらず、`/mcp` への要求に `Authorization: Bearer <トークン>` を求め、一致しなければ 401 を返します（`/healthz` は認証なしで名前と版だけを返します）。

## 仕組み

読み取り・判定・検証の処理はすべて共有ライブラリ [`@shuji-bonji/s1000d-core`](https://www.npmjs.com/package/@shuji-bonji/s1000d-core) にあり、このサーバーは引数の解釈と応答の形だけを持ちます。検証状態は `s1000d-verify-mcp` と同じ関数で作るので、2 つのサーバーの結果は一致します。

## 開発

```sh
npm install
npm test            # 自作のテストデータだけで動く
npm run test:spec   # 利用者が入手した配布物を使う（S1000D_SPEC_DIR で場所を指定。既定 ../../specs/s1000d/issue-7）
npm run build && S1000D_SPEC_DIR=/path/to/issue-7 S1000D_CSDB_DIR=/path/to/csdb npm start   # stdio で起動
```

## ライセンス

MIT。S1000D® は ASD の登録商標です。このソフトウェアは ASD とは無関係で、仕様書・スキーマ・公式サンプルを含みません。
