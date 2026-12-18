/**
 * Zod argument schemas for every builtin tool, plus the todo-list value
 * types, question option coercion, and the model-output file-content
 * coercion helper. Extracted from tools.ts so the dispatcher stays
 * focused on tool behavior.
 */
import { z } from "zod";

export const COMMAND_BLOCK_TIMEOUT_MS = Number(process.env.COMMAND_BLOCK_TIMEOUT_MS) || 600_000;
export const COMMAND_MAX_BLOCK_TIMEOUT_MS = Number(process.env.COMMAND_MAX_BLOCK_TIMEOUT_MS) || 1_800_000;

/**
 * Coerce model-provided file content to a string without data loss.
 * Objects/arrays are JSON-stringified (never `String(obj)` → "[object Object]");
 * numbers/booleans use String(); null/undefined stay undefined for validation.
 */
export function coerceFileContent(raw: unknown): string | undefined {
  if (typeof raw === "string") return raw;
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw === "object") {
    try {
      return JSON.stringify(raw, null, 2);
    } catch {
      return String(raw);
    }
  }
  return String(raw);
}

/**
 * Range arguments for read_file.
 *
 * `offset`/`limit` are canonical (offset = 0-based first line, limit = line
 * count). Models routinely spell the same intent differently, so the common
 * aliases are normalized here instead of being silently dropped — a dropped
 * offset turns a continuation read into a repeat of the file head.
 * `start_line`/`startLine`/`end_line`/`endLine` are 1-based (Cursor-style),
 * `from` is 0-based (offset-style). A call with a line count but no explicit
 * start/end boundary sets `continueFromCursor` so the dispatcher can resume
 * after the previous read of the same file in the conversation.
 */
export const readFileSchema = z
  .object({
    path: z.string().trim().max(100_000).optional(),
    filePath: z.string().trim().max(100_000).optional(),
    file_path: z.string().trim().max(100_000).optional(),
    file: z.string().trim().max(100_000).optional(),
    filename: z.string().trim().max(100_000).optional(),
    targetFile: z.string().trim().max(100_000).optional(),
    TargetFile: z.string().trim().max(100_000).optional(),
    offset: z.number().int().nonnegative().optional(),
    from: z.number().int().nonnegative().optional(),
    start_line: z.number().int().positive().optional(),
    startLine: z.number().int().positive().optional(),
    end_line: z.number().int().positive().optional(),
    endLine: z.number().int().positive().optional(),
    limit: z.number().int().positive().optional(),
    max_lines: z.number().int().positive().optional(),
    maxLines: z.number().int().positive().optional(),
    line_count: z.number().int().positive().optional(),
    count: z.number().int().positive().optional(),
  })
  .transform((data) => {
    const startLine1Based = data.start_line ?? data.startLine;
    const endLine1Based = data.end_line ?? data.endLine;
    const explicitOffset =
      data.offset ??
      data.from ??
      (startLine1Based !== undefined ? Math.max(0, startLine1Based - 1) : undefined);
    const explicitLimit =
      data.limit ?? data.max_lines ?? data.maxLines ?? data.line_count ?? data.count;
    let limit = explicitLimit;
    if (limit === undefined && endLine1Based !== undefined) {
      const firstLine = (explicitOffset ?? 0) + 1;
      limit = Math.max(1, endLine1Based - firstLine + 1);
    }
    return {
      ...data,
      offset: explicitOffset,
      limit,
      continueFromCursor:
        explicitOffset === undefined && explicitLimit !== undefined && endLine1Based === undefined,
      path: data.path || data.filePath || data.file_path || data.file || data.filename || data.targetFile || data.TargetFile || "",
    };
  })
  .refine((data) => data.path.length > 0, {
    path: ["path"],
    message: 'Missing "path" argument. Please specify the workspace-relative path of the file to read.',
  });

export const writeFileSchema = z
  .object({
    path: z.string().trim().max(100_000).optional(),
    filePath: z.string().trim().max(100_000).optional(),
    file_path: z.string().trim().max(100_000).optional(),
    file: z.string().trim().max(100_000).optional(),
    filename: z.string().trim().max(100_000).optional(),
    targetFile: z.string().trim().max(100_000).optional(),
    TargetFile: z.string().trim().max(100_000).optional(),
    // Accept unknown then coerce: models often emit numbers/booleans/objects
    // for content. z.string() would reject before the transform runs (dead
    // coerce). Size is enforced after coercion via the content-length refine.
    content: z.unknown().optional(),
    contents: z.unknown().optional(),
    text: z.unknown().optional(),
    data: z.unknown().optional(),
    code: z.unknown().optional(),
    file_content: z.unknown().optional(),
    CodeContent: z.unknown().optional(),
  })
  .transform((data) => {
    const rawContent = data.content ?? data.contents ?? data.text ?? data.data ?? data.code ?? data.file_content ?? data.CodeContent;
    return {
      path: (data.path || data.filePath || data.file_path || data.file || data.filename || data.targetFile || data.TargetFile || "").trim(),
      content: coerceFileContent(rawContent),
      hasContent: rawContent !== undefined && rawContent !== null,
    };
  })
  .refine((data) => data.path.length > 0, {
    path: ["path"],
    message: 'Missing "path" argument. Please specify the path of the file to write.',
  })
  .refine((data) => data.hasContent, {
    path: ["content"],
    message: 'Missing "content" argument. Please provide the text content to write into the file.',
  })
  .refine((data) => (data.content?.length ?? 0) <= 25_000_000, {
    path: ["content"],
    message: "Content exceeds maximum size of 25,000,000 characters.",
  })
  .transform((data) => ({
    path: data.path,
    content: data.content ?? "",
  }));

export const editFileSchema = z
  .object({
    path: z.string().trim().max(100_000).optional(),
    filePath: z.string().trim().max(100_000).optional(),
    file_path: z.string().trim().max(100_000).optional(),
    file: z.string().trim().max(100_000).optional(),
    filename: z.string().trim().max(100_000).optional(),
    targetFile: z.string().trim().max(100_000).optional(),
    TargetFile: z.string().trim().max(100_000).optional(),
    find: z.string().max(25_000_000).optional(),
    old_string: z.string().max(25_000_000).optional(),
    oldText: z.string().max(25_000_000).optional(),
    search: z.string().max(25_000_000).optional(),
    TargetContent: z.string().max(25_000_000).optional(),
    // Replace accepts unknown then coerces (object/number/boolean → string)
    // so structured model output writes JSON instead of failing zod.
    replace: z.unknown().optional(),
    new_string: z.unknown().optional(),
    newText: z.unknown().optional(),
    replacement: z.unknown().optional(),
    ReplacementContent: z.unknown().optional(),
    replaceAll: z.boolean().optional(),
    all: z.boolean().optional(),
    AllowMultiple: z.boolean().optional(),
  })
  .transform((data) => {
    const replaceRaw = data.replace ?? data.new_string ?? data.newText ?? data.replacement ?? data.ReplacementContent;
    const coercedReplace = coerceFileContent(replaceRaw);
    return {
      path: data.path || data.filePath || data.file_path || data.file || data.filename || data.targetFile || data.TargetFile || "",
      find: data.find ?? data.old_string ?? data.oldText ?? data.search ?? data.TargetContent ?? "",
      replace: coercedReplace ?? "",
      // null is missing, not delete — explicit "" deletes (parity with write_file content).
      hasReplace: replaceRaw !== undefined && replaceRaw !== null,
      replaceAll: data.replaceAll ?? data.all ?? data.AllowMultiple,
    };
  })
  .refine((data) => data.path.length > 0, {
    path: ["path"],
    message: 'Missing "path" argument. Please specify the path of the file to edit.',
  })
  .refine((data) => data.find.length > 0, {
    path: ["find"],
    message: 'Missing "find" argument. Please specify the exact string to find and replace.',
  })
  .refine((data) => data.hasReplace, {
    path: ["replace"],
    message: 'Missing "replace" argument. Please provide the replacement text (pass an empty string explicitly to delete).',
  });
export const listDirSchema = z
  .object({
    path: z.string().trim().max(100_000).optional(),
    dir: z.string().trim().max(100_000).optional(),
    directory: z.string().trim().max(100_000).optional(),
    filePath: z.string().trim().max(100_000).optional(),
    SearchDirectory: z.string().trim().max(100_000).optional(),
  })
  .transform((data) => ({
    path: (data.path || data.dir || data.directory || data.filePath || data.SearchDirectory || ".").trim(),
  }));
export const runCommandSchema = z
  .object({
    command: z.string().trim().max(100_000).optional(),
    CommandLine: z.string().trim().max(100_000).optional(),
    cmd: z.string().trim().max(100_000).optional(),
    Command: z.string().trim().max(100_000).optional(),
    shell: z.enum(["bash", "pwsh", "powershell", "cmd", "zsh"]).optional(),
    WaitMsBeforeAsync: z.number().optional(),
    readyPattern: z.string().trim().min(1).max(256).optional(),
  })
  .transform((data) => ({
    ...data,
    command: data.command || data.CommandLine || data.cmd || data.Command || "",
  }))
  .refine((data) => data.command.length > 0, {
    message: "A command string (command, CommandLine, cmd, or Command) is required",
  });
export const commandStopSchema = z
  .object({
    commandId: z.string().trim().min(1).max(300).optional(),
  })
  .optional();
export const webSearchSchema = z
  .object({
    query: z.string().trim().max(100_000).optional(),
    q: z.string().trim().max(100_000).optional(),
    search: z.string().trim().max(100_000).optional(),
    searchTerm: z.string().trim().max(100_000).optional(),
    prompt: z.string().trim().max(100_000).optional(),
  })
  .transform((data) => ({
    query: (data.query || data.q || data.search || data.searchTerm || data.prompt || "").trim(),
  }))
  .refine((data) => data.query.length > 0, {
    path: ["query"],
    message: 'Missing "query" argument. Please provide a search query.',
  });
export const httpFetchSchema = z
  .object({
    url: z.string().trim().max(100_000).optional(),
    uri: z.string().trim().max(100_000).optional(),
    link: z.string().trim().max(100_000).optional(),
    href: z.string().trim().max(100_000).optional(),
  })
  .transform((data) => ({
    url: (data.url || data.uri || data.link || data.href || "").trim(),
  }))
  .refine((data) => data.url.length > 0, {
    path: ["url"],
    message: 'Missing "url" argument. Please specify the HTTP/HTTPS URL to fetch.',
  });
export const browserOpenSchema = z.object({ url: z.string().trim().min(1).max(100_000) });
export const browserClickSchema = z
  .object({
    ref: z.string().trim().max(300).optional(),
    selector: z.string().trim().max(300).optional(),
  })
  .transform((data) => ({ ref: (data.ref || data.selector || "").trim() }))
  .refine((data) => data.ref.length > 0, {
    path: ["ref"],
    message: 'Missing "ref" or "selector" argument.',
  });
export const browserTypeSchema = z
  .object({
    ref: z.string().trim().max(300).optional(),
    selector: z.string().trim().max(300).optional(),
    text: z.string().max(100_000),
    append: z.boolean().optional(),
    submit: z.boolean().optional(),
  })
  .transform((data) => ({
    ref: (data.ref || data.selector || "").trim(),
    text: data.text,
    append: data.append,
    submit: data.submit,
  }))
  .refine((data) => data.ref.length > 0, {
    path: ["ref"],
    message: 'Missing "ref" or "selector" argument.',
  });
export const browserScrollSchema = z.object({
  direction: z.enum(["up", "down", "left", "right"]).optional().default("down"),
  px: z.number().int().optional(),
  selector: z.string().trim().max(300).optional(),
  toElement: z.string().trim().max(300).optional(),
});
export const browserSelectSchema = z
  .object({
    ref: z.string().trim().max(300).optional(),
    selector: z.string().trim().max(300).optional(),
    values: z.union([z.string().max(1000), z.array(z.string().max(1000)).min(1).max(50)]),
  })
  .transform((data) => ({
    ref: (data.ref || data.selector || "").trim(),
    values: data.values,
  }))
  .refine((data) => data.ref.length > 0, {
    path: ["ref"],
    message: 'Missing "ref" or "selector" argument.',
  });
export const browserWaitSchema = z.object({
  selector: z.string().trim().max(300).optional(),
  text: z.string().max(2000).optional(),
  url: z.string().max(2000).optional(),
  load: z.enum(["load", "domcontentloaded", "networkidle"]).optional(),
  ms: z.number().optional(),
});
export const browserClearOptSchema = z.object({ clear: z.boolean().optional() }).optional();
export const browserDownloadSchema = z
  .object({
    ref: z.string().trim().max(300).optional(),
    selector: z.string().trim().max(300).optional(),
    fileName: z.string().trim().max(180).optional(),
  })
  .transform((data) => ({
    ref: (data.ref || data.selector || "").trim(),
    fileName: data.fileName,
  }))
  .refine((data) => data.ref.length > 0, {
    path: ["ref"],
    message: 'Missing "ref" or "selector" argument.',
  });
export const browserVoidSchema = z.object({}).optional();
export const loadSkillSchema = z.object({ name: z.string().trim().min(1).max(160) });
export const lspDiagnosticsSchema = z.object({ path: z.string().trim().min(1).max(1000).optional() }).optional();
export const lspLocationSchema = z.object({
  path: z.string().trim().min(1).max(1000),
  line: z.number().int().min(1),
  col: z.number().int().min(1),
});
export const lspSymbolsSchema = z.object({ path: z.string().trim().min(1).max(1000) });
export const gitDiffSchema = z
  .object({
    path: z.string().trim().min(1).max(1000).optional(),
    staged: z.boolean().optional(),
  })
  .optional();
export const gitLogSchema = z.object({ limit: z.number().int().min(1).max(100).optional() }).optional();
export const mcpCallSchema = z.object({
  server: z.string().trim().min(1).max(120),
  tool: z.string().trim().min(1).max(120),
  args: z.record(z.string(), z.unknown()).optional(),
});

export const officeInspectSchema = z.object({
  path: z.string().trim().min(1).max(1000),
  sheet: z.string().trim().min(1).max(200).optional(),
  range: z.string().trim().min(1).max(60).optional(),
  slideIndex: z.number().int().min(1).optional(),
  pageRange: z.string().trim().min(1).max(40).optional(),
  visual: z.boolean().optional(),
  maxPages: z.number().int().min(1).max(8).optional(),
  dpi: z.number().int().min(72).max(200).optional(),
});

export const docxHeadingLevelSchema = z
  .number()
  .int()
  .min(1)
  .max(6)
  .transform((n) => n as 1 | 2 | 3 | 4 | 5 | 6)
  .optional();

export const docxAlignSchema = z.enum(["left", "center", "right", "justify"]).optional();

export const docxRunInputSchema = z.object({
  text: z.string().max(100_000),
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  underline: z.boolean().optional(),
  strike: z.boolean().optional(),
  color: z.string().max(50).optional(),
  highlight: z.string().max(50).optional(),
  fontSizePt: z.number().min(4).max(200).optional(),
  fontFamily: z.string().max(120).optional(),
  href: z.string().max(2000).optional(),
});

export const docxParagraphStyleShape = {
  headingLevel: docxHeadingLevelSchema,
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  underline: z.boolean().optional(),
  strike: z.boolean().optional(),
  fontSizePt: z.number().min(4).max(200).optional(),
  fontFamily: z.string().max(120).optional(),
  color: z.string().max(50).optional(),
  highlight: z.string().max(50).optional(),
  align: docxAlignSchema,
  spaceBeforePt: z.number().min(0).max(500).optional(),
  spaceAfterPt: z.number().min(0).max(500).optional(),
  lineHeight: z.number().min(0.5).max(5).optional(),
  listType: z.enum(["bullet", "number"]).optional(),
  listLevel: z.number().int().min(0).max(8).optional(),
  backgroundColor: z.string().max(50).optional(),
  borderLeft: z.string().max(50).optional(),
  runs: z.array(docxRunInputSchema).max(500).optional(),
};

export const docxAnchorSchema = z.object({
  position: z.enum(["before", "after"]).optional(),
  paragraphIndex: z.number().int().min(0).optional(),
  tableIndex: z.number().int().min(0).optional(),
  bodyIndex: z.number().int().min(0).optional(),
  matchText: z.string().max(1000).optional(),
});

export const docxTableCellBordersSchema = z.object({
  top: z.union([z.string().max(50), z.boolean()]).optional(),
  right: z.union([z.string().max(50), z.boolean()]).optional(),
  bottom: z.union([z.string().max(50), z.boolean()]).optional(),
  left: z.union([z.string().max(50), z.boolean()]).optional(),
  all: z.union([z.string().max(50), z.boolean()]).optional(),
  color: z.string().max(50).optional(),
  sz: z.number().min(1).max(96).optional(),
});

export const docxTableCellStyleFields = {
  text: z.string().max(10_000).optional(),
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  underline: z.boolean().optional(),
  fontFamily: z.string().max(120).optional(),
  fontSizePt: z.number().min(4).max(200).optional(),
  color: z.string().max(50).optional(),
  fill: z.string().max(50).optional(),
  backgroundColor: z.string().max(50).optional(),
  align: docxAlignSchema,
  vAlign: z.enum(["top", "middle", "bottom"]).optional(),
  borders: docxTableCellBordersSchema.optional(),
};

export const docxClonedRowCellSchema = z.union([
  z.string().max(10_000),
  z.object(docxTableCellStyleFields),
]);

export const docxEditOperationSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("append_paragraph"), text: z.string().max(100_000), ...docxParagraphStyleShape }),
  z.object({
    type: z.literal("insert_paragraph"),
    index: z.number().int().min(0).optional(),
    anchor: docxAnchorSchema.optional(),
    text: z.string().max(100_000),
    ...docxParagraphStyleShape,
  }),
  z.object({
    type: z.literal("replace_paragraph"),
    index: z.number().int().min(0),
    text: z.string().max(100_000),
    ...docxParagraphStyleShape,
  }),
  z.object({ type: z.literal("delete_paragraph"), index: z.number().int().min(0) }),
  z.object({
    type: z.literal("update_paragraph_style"),
    index: z.number().int().min(0),
    align: docxAlignSchema,
    spaceBeforePt: z.number().min(0).max(500).optional(),
    spaceAfterPt: z.number().min(0).max(500).optional(),
    lineHeight: z.number().min(0.5).max(5).optional(),
    backgroundColor: z.string().max(50).optional(),
    borderLeft: z.string().max(50).optional(),
    bold: z.boolean().optional(),
    italic: z.boolean().optional(),
    underline: z.boolean().optional(),
    strike: z.boolean().optional(),
    fontSizePt: z.number().min(4).max(200).optional(),
    fontFamily: z.string().max(120).optional(),
    color: z.string().max(50).optional(),
    highlight: z.string().max(50).optional(),
  }),
  z.object({
    type: z.literal("replace_text"),
    search: z.string().min(1).max(10_000),
    replace: z.string().max(100_000),
    all: z.boolean().optional(),
    scope: z.enum(["all", "body", "headers_footers"]).optional(),
  }),
  z.object({
    type: z.literal("append_table"),
    headers: z.array(z.string().max(1000)).min(1).max(50),
    rows: z.array(z.array(z.string().max(10_000)).max(50)).max(500),
    headerFill: z.string().max(50).optional(),
    zebraFill: z.string().max(50).optional(),
    borderColor: z.string().max(50).optional(),
    colWidthsPct: z.array(z.number().min(1).max(100)).max(50).optional(),
  }),
  z.object({
    type: z.literal("insert_table"),
    index: z.number().int().min(0).optional(),
    anchor: docxAnchorSchema.optional(),
    headers: z.array(z.string().max(1000)).min(1).max(50),
    rows: z.array(z.array(z.string().max(10_000)).max(50)).max(500),
    headerFill: z.string().max(50).optional(),
    zebraFill: z.string().max(50).optional(),
    borderColor: z.string().max(50).optional(),
    colWidthsPct: z.array(z.number().min(1).max(100)).max(50).optional(),
  }),
  z.object({
    type: z.literal("update_table"),
    tableIndex: z.number().int().min(0),
    setCells: z
      .array(
        z.object({
          row: z.number().int().min(0),
          col: z.number().int().min(0),
          ...docxTableCellStyleFields,
        }),
      )
      .max(500)
      .optional(),
    appendRows: z.array(z.array(z.string().max(10_000)).max(50)).max(500).optional(),
    deleteRowIndex: z.number().int().min(0).optional(),
    headerFill: z.string().max(50).optional(),
    zebraFill: z.string().max(50).optional(),
    borderColor: z.string().max(50).optional(),
  }),
  z.object({
    type: z.literal("clone_table_row"),
    tableIndex: z.number().int().min(0),
    sourceRowIndex: z.number().int().min(0),
    insertAtRowIndex: z.number().int().min(0).optional(),
    count: z.number().int().min(1).max(200).optional(),
    cells: z.array(docxClonedRowCellSchema).max(50).optional(),
    rows: z.array(z.array(docxClonedRowCellSchema).max(50)).max(200).optional(),
  }),
  z.object({
    type: z.literal("merge_table_cells"),
    tableIndex: z.number().int().min(0),
    startRow: z.number().int().min(0),
    startCol: z.number().int().min(0),
    endRow: z.number().int().min(0),
    endCol: z.number().int().min(0),
  }),
  z.object({
    type: z.literal("copy_block"),
    source: docxAnchorSchema,
    target: docxAnchorSchema.optional(),
    stripNumPr: z.boolean().optional(),
    stripAutoSpacing: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("insert_image"),
    imagePath: z.string().trim().min(1).max(1000),
    widthPt: z.number().min(10).max(2000).optional(),
    heightPt: z.number().min(10).max(2000).optional(),
    alt: z.string().max(300).optional(),
    index: z.number().int().min(0).optional(),
    anchor: docxAnchorSchema.optional(),
    tableIndex: z.number().int().min(0).optional(),
    rowIndex: z.number().int().min(0).optional(),
    colIndex: z.number().int().min(0).optional(),
    replaceCellContent: z.boolean().optional(),
    align: z.enum(["left", "center", "right"]).optional(),
  }),
  z.object({
    type: z.literal("set_header_footer"),
    headerText: z.string().max(2000).optional(),
    footerText: z.string().max(2000).optional(),
    align: z.enum(["left", "center", "right"]).optional(),
  }),
  z.object({
    type: z.literal("set_page_setup"),
    orientation: z.enum(["portrait", "landscape"]).optional(),
    preset: z.enum(["letter", "a4"]).optional(),
    widthPt: z.number().min(100).max(3000).optional(),
    heightPt: z.number().min(100).max(3000).optional(),
    marginTopPt: z.number().min(0).max(500).optional(),
    marginRightPt: z.number().min(0).max(500).optional(),
    marginBottomPt: z.number().min(0).max(500).optional(),
    marginLeftPt: z.number().min(0).max(500).optional(),
  }),
  z.object({
    type: z.literal("insert_page_break"),
    index: z.number().int().min(0).optional(),
    anchor: docxAnchorSchema.optional(),
  }),
]);

export const officeEditDocxSchema = z.object({
  path: z.string().trim().min(1).max(1000),
  copy_from: z.string().trim().min(1).max(1000).optional(),
  operations: z.array(docxEditOperationSchema).min(1).max(200),
});

export const pptxGeometrySchema = z
  .enum(["rect", "roundRect", "ellipse", "line", "triangle", "rightArrow", "leftArrow", "upArrow", "downArrow", "diamond"])
  .optional();

export const pptxEditOperationSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("append_slide"),
    title: z.string().max(1000).optional(),
    body: z.array(z.string().max(50_000)).max(100).optional(),
    bullets: z.array(z.string().max(50_000)).max(100).optional(),
    notes: z.string().max(50_000).optional(),
    layout: z.enum(["title", "content", "blank"]).optional(),
    backgroundColor: z.string().max(50).optional(),
    titleColor: z.string().max(50).optional(),
    textColor: z.string().max(50).optional(),
    fontFamily: z.string().max(120).optional(),
  }),
  z.object({
    type: z.literal("update_slide_text"),
    slideIndex: z.number().int().min(1),
    title: z.string().max(1000).optional(),
    body: z.array(z.string().max(50_000)).max(100).optional(),
    bullets: z.array(z.string().max(50_000)).max(100).optional(),
  }),
  z.object({
    type: z.literal("replace_text"),
    search: z.string().min(1).max(10_000),
    replace: z.string().max(100_000),
    slideIndex: z.number().int().min(1).optional(),
    all: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("set_notes"),
    slideIndex: z.number().int().min(1),
    notes: z.string().max(50_000),
  }),
  z.object({
    type: z.literal("delete_slide"),
    slideIndex: z.number().int().min(1),
  }),
  z.object({
    type: z.literal("reorder_slide"),
    fromIndex: z.number().int().min(1),
    toIndex: z.number().int().min(1),
  }),
  z.object({
    type: z.literal("duplicate_slide"),
    slideIndex: z.number().int().min(1),
    insertAt: z.number().int().min(1).optional(),
  }),
  z.object({
    type: z.literal("add_shape"),
    slideIndex: z.number().int().min(1),
    geometry: pptxGeometrySchema,
    leftPct: z.number().min(-50).max(150),
    topPct: z.number().min(-50).max(150),
    widthPct: z.number().min(0.1).max(150),
    heightPct: z.number().min(0.1).max(150),
    text: z.string().max(50_000).optional(),
    fillColor: z.string().max(50).optional(),
    borderColor: z.string().max(50).optional(),
    borderWidthPt: z.number().min(0).max(50).optional(),
    textColor: z.string().max(50).optional(),
    fontSizePt: z.number().min(4).max(200).optional(),
    bold: z.boolean().optional(),
    fontFamily: z.string().max(120).optional(),
    align: z.enum(["left", "center", "right"]).optional(),
  }),
  z.object({
    type: z.literal("update_element"),
    slideIndex: z.number().int().min(1),
    elementIndex: z.number().int().min(0),
    text: z.string().max(50_000).optional(),
    paragraphs: z.array(z.string().max(50_000)).max(200).optional(),
    leftPct: z.number().min(-50).max(150).optional(),
    topPct: z.number().min(-50).max(150).optional(),
    widthPct: z.number().min(0.1).max(150).optional(),
    heightPct: z.number().min(0.1).max(150).optional(),
    fillColor: z.string().max(50).optional(),
    borderColor: z.string().max(50).optional(),
    textColor: z.string().max(50).optional(),
    fontSizePt: z.number().min(4).max(200).optional(),
    bold: z.boolean().optional(),
    align: z.enum(["left", "center", "right"]).optional(),
  }),
  z.object({
    type: z.literal("delete_element"),
    slideIndex: z.number().int().min(1),
    elementIndex: z.number().int().min(0),
  }),
  z.object({
    type: z.literal("add_table"),
    slideIndex: z.number().int().min(1),
    leftPct: z.number().min(0).max(100).optional(),
    topPct: z.number().min(0).max(100).optional(),
    widthPct: z.number().min(1).max(100).optional(),
    heightPct: z.number().min(1).max(100).optional(),
    headers: z.array(z.string().max(1000)).min(1).max(30),
    rows: z.array(z.array(z.string().max(10_000)).max(30)).max(200),
    headerFill: z.string().max(50).optional(),
    zebraFill: z.string().max(50).optional(),
    borderColor: z.string().max(50).optional(),
    fontSizePt: z.number().min(4).max(100).optional(),
  }),
  z.object({
    type: z.literal("add_image"),
    slideIndex: z.number().int().min(1),
    imagePath: z.string().trim().min(1).max(1000),
    leftPct: z.number().min(-50).max(150),
    topPct: z.number().min(-50).max(150),
    widthPct: z.number().min(0.1).max(150),
    heightPct: z.number().min(0.1).max(150),
    alt: z.string().max(300).optional(),
  }),
  z.object({
    type: z.literal("set_slide_background"),
    slideIndex: z.number().int().min(1),
    backgroundColor: z.string().trim().min(1).max(50),
  }),
]);

export const officeEditPptxSchema = z.object({
  path: z.string().trim().min(1).max(1000),
  copy_from: z.string().trim().min(1).max(1000).optional(),
  operations: z.array(pptxEditOperationSchema).min(1).max(200),
});

export const xlsxCellScalarSchema = z.union([z.string().max(50_000), z.number(), z.boolean(), z.null()]);
export const xlsxBorderStyleSchema = z.enum(["thin", "medium", "thick", "dashed", "dotted", "double"]);

export const xlsxApplyStyleSchema = z.object({
  bold: z.boolean().optional(),
  italic: z.boolean().optional(),
  underline: z.boolean().optional(),
  strike: z.boolean().optional(),
  fontFamily: z.string().max(120).optional(),
  fontSizePt: z.number().min(4).max(200).optional(),
  color: z.string().max(50).optional(),
  textColor: z.string().max(50).optional(),
  fontColor: z.string().max(50).optional(),
  fillColor: z.string().max(50).optional(),
  backgroundColor: z.string().max(50).optional(),
  bgColor: z.string().max(50).optional(),
  fill: z.string().max(50).optional(),
  horizontalAlign: z.enum(["left", "center", "right"]).optional(),
  verticalAlign: z.enum(["top", "middle", "bottom"]).optional(),
  wrapText: z.boolean().optional(),
  numFmt: z.string().max(200).optional(),
  numberFormat: z.string().max(200).optional(),
  format: z.string().max(200).optional(),
  borderAll: z.boolean().optional(),
  borderOutline: z.boolean().optional(),
  borderBottom: z.boolean().optional(),
  borderTop: z.boolean().optional(),
  borderLeft: z.boolean().optional(),
  borderRight: z.boolean().optional(),
  borderStyle: xlsxBorderStyleSchema.optional(),
  borderColor: z.string().max(50).optional(),
  borders: z
    .object({
      top: z.union([z.string().max(50), z.boolean()]).optional(),
      right: z.union([z.string().max(50), z.boolean()]).optional(),
      bottom: z.union([z.string().max(50), z.boolean()]).optional(),
      left: z.union([z.string().max(50), z.boolean()]).optional(),
      all: z.union([z.string().max(50), z.boolean()]).optional(),
      style: xlsxBorderStyleSchema.optional(),
      color: z.string().max(50).optional(),
    })
    .optional(),
});

export const xlsxEditOperationSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("add_sheet"), name: z.string().trim().min(1).max(100), index: z.number().int().min(0).optional() }),
  z.object({ type: z.literal("rename_sheet"), sheet: z.string().trim().min(1).max(100), newName: z.string().trim().min(1).max(100) }),
  z.object({ type: z.literal("delete_sheet"), sheet: z.string().trim().min(1).max(100) }),
  z.object({ type: z.literal("duplicate_sheet"), sourceSheet: z.string().trim().min(1).max(100), newName: z.string().trim().min(1).max(100) }),
  z.object({ type: z.literal("reorder_sheet"), sheet: z.string().trim().min(1).max(100), toIndex: z.number().int().min(0) }),
  z.object({
    type: z.literal("set_cells"),
    sheet: z.string().max(100).optional(),
    cells: z.record(z.string(), xlsxCellScalarSchema).optional(),
    startCell: z.string().max(30).optional(),
    values: z.array(z.array(xlsxCellScalarSchema).max(200)).max(5000).optional(),
  }),
  z.object({
    type: z.literal("apply_style"),
    sheet: z.string().max(100).optional(),
    range: z.string().trim().min(1).max(60),
    style: xlsxApplyStyleSchema,
  }),
  z.object({ type: z.literal("merge_cells"), sheet: z.string().max(100).optional(), range: z.string().trim().min(1).max(60) }),
  z.object({ type: z.literal("unmerge_cells"), sheet: z.string().max(100).optional(), range: z.string().trim().min(1).max(60) }),
  z.object({
    type: z.literal("set_column_widths"),
    sheet: z.string().max(100).optional(),
    widths: z.record(z.string(), z.number().min(1).max(255)),
  }),
  z.object({
    type: z.literal("auto_fit_columns"),
    sheet: z.string().max(100).optional(),
    minWidth: z.number().min(1).max(100).optional(),
    maxWidth: z.number().min(1).max(255).optional(),
    padding: z.number().min(0).max(20).optional(),
  }),
  z.object({
    type: z.literal("set_row_heights"),
    sheet: z.string().max(100).optional(),
    heights: z.record(z.string(), z.number().min(1).max(500)),
  }),
  z.object({
    type: z.literal("set_sheet_view"),
    sheet: z.string().max(100).optional(),
    freezeRows: z.number().int().min(0).max(500).optional(),
    freezeCols: z.number().int().min(0).max(100).optional(),
    showGridLines: z.boolean().optional(),
    tabColor: z.string().max(50).optional(),
    setActiveSheet: z.boolean().optional(),
  }),
  z.object({ type: z.literal("insert_rows"), sheet: z.string().max(100).optional(), rowIndex: z.number().int().min(1), count: z.number().int().min(1).max(1000).optional() }),
  z.object({ type: z.literal("delete_rows"), sheet: z.string().max(100).optional(), rowIndex: z.number().int().min(1), count: z.number().int().min(1).max(1000).optional() }),
  z.object({
    type: z.literal("insert_columns"),
    sheet: z.string().max(100).optional(),
    column: z.union([z.string().trim().min(1).max(10), z.number().int().min(1)]),
    count: z.number().int().min(1).max(100).optional(),
  }),
  z.object({
    type: z.literal("delete_columns"),
    sheet: z.string().max(100).optional(),
    column: z.union([z.string().trim().min(1).max(10), z.number().int().min(1)]),
    count: z.number().int().min(1).max(100).optional(),
  }),
  z.object({
    type: z.literal("sort_range"),
    sheet: z.string().max(100).optional(),
    range: z.string().trim().min(1).max(60),
    byColumn: z.union([z.string().trim().min(1).max(10), z.number().int().min(1)]),
    order: z.enum(["asc", "desc"]).optional(),
    hasHeader: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("set_auto_filter"),
    sheet: z.string().max(100).optional(),
    range: z.string().trim().min(1).max(60).nullable(),
  }),
  z.object({
    type: z.literal("replace_text"),
    sheet: z.string().max(100).optional(),
    search: z.string().min(1).max(10_000),
    replace: z.string().max(50_000),
    includeFormulas: z.boolean().optional(),
    all: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("clear_range"),
    sheet: z.string().max(100).optional(),
    range: z.string().trim().min(1).max(60),
    clearStyles: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("import_csv"),
    sheet: z.string().max(100).optional(),
    csvText: z.string().max(2_000_000),
    startCell: z.string().max(30).optional(),
    delimiter: z.string().max(5).optional(),
    autoFit: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("add_chart"),
    sheet: z.string().max(100).optional(),
    chartType: z.enum(["bar", "col", "line", "scatter", "pie"]),
    title: z.string().max(300).optional(),
    fromCell: z.string().trim().min(1).max(30),
    toCell: z.string().trim().min(1).max(30).optional(),
    categoriesRange: z.string().trim().min(1).max(100).optional(),
    series: z
      .array(
        z.object({
          name: z.string().max(200).optional(),
          valuesRange: z.string().trim().min(1).max(100),
          categoriesRange: z.string().trim().min(1).max(100).optional(),
          color: z.string().max(50).optional(),
          showMarkers: z.boolean().optional(),
        }),
      )
      .min(1)
      .max(20),
    xAxisTitle: z.string().max(200).optional(),
    yAxisTitle: z.string().max(200).optional(),
    logX: z.boolean().optional(),
    logY: z.boolean().optional(),
  }),
  z.object({
    type: z.literal("add_image"),
    sheet: z.string().max(100).optional(),
    imagePath: z.string().trim().min(1).max(1000),
    fromCell: z.string().trim().min(1).max(30),
    toCell: z.string().trim().min(1).max(30).optional(),
    widthPx: z.number().min(10).max(4000).optional(),
    heightPx: z.number().min(10).max(4000).optional(),
    alt: z.string().max(300).optional(),
  }),
]);

export const officeEditXlsxSchema = z.object({
  path: z.string().trim().min(1).max(1000),
  copy_from: z.string().trim().min(1).max(1000).optional(),
  operations: z.array(xlsxEditOperationSchema).min(1).max(200),
});

export const readDocSchema = z.object({
  path: z.string().trim().min(1).max(100_000),
});
export const spawnSubagentSchema = z.object({
  name: z.string().trim().min(1).max(120),
  task: z.string().trim().min(1).max(32_000),
  systemPrompt: z.string().trim().max(16_000).optional(),
  allowedTools: z.array(z.string()).optional(),
  // NOTE: no maxIterations knob for the model — step caps are operator
  // config (env/UI), never per-spawn model choices (models invent tiny caps).
});
export const getSubagentSchema = z.object({
  id: z.string().trim().min(1).max(120),
});
export const messageSubagentSchema = z.object({
  id: z.string().trim().min(1).max(200),
  message: z.string().trim().min(1).max(8000),
});

export const multiEditOpSchema = z
  .object({
    find: z.string().max(25_000_000).optional(),
    old_string: z.string().max(25_000_000).optional(),
    oldText: z.string().max(25_000_000).optional(),
    search: z.string().max(25_000_000).optional(),
    TargetContent: z.string().max(25_000_000).optional(),
    replace: z.unknown().optional(),
    new_string: z.unknown().optional(),
    newText: z.unknown().optional(),
    replacement: z.unknown().optional(),
    ReplacementContent: z.unknown().optional(),
    replaceAll: z.boolean().optional(),
    all: z.boolean().optional(),
    AllowMultiple: z.boolean().optional(),
  })
  .transform((data) => {
    const replaceRaw = data.replace ?? data.new_string ?? data.newText ?? data.replacement ?? data.ReplacementContent;
    return {
      find: data.find ?? data.old_string ?? data.oldText ?? data.search ?? data.TargetContent ?? "",
      replace: coerceFileContent(replaceRaw) ?? "",
      // null is missing, not delete (parity with edit_file/write_file).
      hasReplace: replaceRaw !== undefined && replaceRaw !== null,
      replaceAll: data.replaceAll ?? data.all ?? data.AllowMultiple,
    };
  })
  .refine((data) => data.find.length > 0, {
    path: ["find"],
    message: 'Missing "find" in multi_edit edit operation.',
  })
  .refine((data) => data.hasReplace, {
    path: ["replace"],
    message: 'Missing "replace" in multi_edit edit operation (pass an empty string explicitly to delete).',
  });

export const multiEditSchema = z
  .object({
    path: z.string().trim().max(100_000).optional(),
    filePath: z.string().trim().max(100_000).optional(),
    file_path: z.string().trim().max(100_000).optional(),
    file: z.string().trim().max(100_000).optional(),
    filename: z.string().trim().max(100_000).optional(),
    targetFile: z.string().trim().max(100_000).optional(),
    TargetFile: z.string().trim().max(100_000).optional(),
    edits: z.array(multiEditOpSchema).min(1).max(200),
  })
  .transform((data) => ({
    path: (data.path || data.filePath || data.file_path || data.file || data.filename || data.targetFile || data.TargetFile || "").trim(),
    edits: data.edits,
  }))
  .refine((data) => data.path.length > 0, {
    path: ["path"],
    message: 'Missing "path" argument. Please specify the path of the file to edit.',
  });
export const globSchema = z
  .object({
    pattern: z.string().trim().max(500).optional(),
    glob: z.string().trim().max(500).optional(),
    match: z.string().trim().max(500).optional(),
    query: z.string().trim().max(500).optional(),
    Pattern: z.string().trim().max(500).optional(),
    path: z.string().trim().max(100_000).optional(),
    dir: z.string().trim().max(100_000).optional(),
    directory: z.string().trim().max(100_000).optional(),
    SearchDirectory: z.string().trim().max(100_000).optional(),
  })
  .transform((data) => ({
    pattern: (data.pattern || data.glob || data.match || data.query || data.Pattern || "").trim(),
    path: (data.path || data.dir || data.directory || data.SearchDirectory || "").trim() || undefined,
  }))
  .refine((data) => data.pattern.length > 0, {
    path: ["pattern"],
    message: 'Missing "pattern" argument. Please specify a glob pattern (e.g. "**/*.ts").',
  });

export type TodoStatus = "pending" | "in_progress" | "completed";
export type TodoPriority = "high" | "medium" | "low";

export interface AgentTodo {
  id: string;
  content: string;
  status: TodoStatus;
  priority?: TodoPriority;
}

export const todoItemSchema = z.object({
  id: z.string().trim().min(1).max(120),
  content: z.string().trim().min(1).max(2000),
  status: z.enum(["pending", "in_progress", "completed"]),
  priority: z.enum(["high", "medium", "low"]).optional(),
});
export const todoWriteSchema = z
  .object({
    todos: z.array(todoItemSchema).max(200).optional(),
    items: z.array(todoItemSchema).max(200).optional(),
    tasks: z.array(todoItemSchema).max(200).optional(),
    todoList: z.array(todoItemSchema).max(200).optional(),
  })
  .refine((data) => data.todos !== undefined || data.items !== undefined || data.tasks !== undefined || data.todoList !== undefined, {
    message: "Missing \"todos\" argument. Provide a todos/items/tasks array (use [] to clear explicitly).",
  })
  .transform((data) => ({
    todos: data.todos || data.items || data.tasks || data.todoList || [],
  }));
export const todoReadSchema = z.object({}).optional();

export const questionOptionItemSchema = z.union([
  z.string().trim().min(1).max(500),
  z.number().transform((n) => String(n)),
  z
    .object({
      label: z.unknown().optional(),
      value: z.unknown().optional(),
      text: z.unknown().optional(),
      option: z.unknown().optional(),
      title: z.unknown().optional(),
      name: z.unknown().optional(),
    })
    .transform((o) => {
      const val = o.label ?? o.value ?? o.text ?? o.option ?? o.title ?? o.name;
      return typeof val === "string" ? val.trim() : typeof val === "number" ? String(val) : "";
    }),
]);

export const TRUE_STRINGS = new Set(["true", "1", "yes", "y", "on"]);

export const booleanOrString = z.union([
  z.boolean(),
  z
    .string()
    .transform((s) => {
      const norm = s.trim().toLowerCase();
      if (TRUE_STRINGS.has(norm)) return true;
      // Tolerant but explicit: "yes"/"y"/"on" map to true like "true"/"1";
      // anything else ("false"/"0"/"no"/"n"/"off"/unknown) fails closed to
      // single-select rather than throwing on model variance.
      return false;
    }),
]);

export const questionItemSchema = z
  .object({
    question: z.string().trim().max(5000).optional(),
    title: z.string().trim().max(5000).optional(),
    prompt: z.string().trim().max(5000).optional(),
    text: z.string().trim().max(5000).optional(),
    options: z.array(questionOptionItemSchema).max(20).optional(),
    is_multi_select: booleanOrString.optional(),
    isMultiSelect: booleanOrString.optional(),
    multiSelect: booleanOrString.optional(),
    multiple: booleanOrString.optional(),
  })
  .transform((data) => {
    const q = (data.question || data.title || data.prompt || data.text || "").trim();
    const isMulti = Boolean(
      data.is_multi_select ?? data.isMultiSelect ?? data.multiSelect ?? data.multiple ?? false
    );
    // Unrecognized object options normalize to "" and are filtered; an empty
    // result means "no usable options" → undefined (free-text) rather than an
    // empty chip list.
    const opts = data.options?.filter((o) => typeof o === "string" && o.trim().length > 0);
    return {
      question: q,
      options: opts && opts.length > 0 ? opts : undefined,
      is_multi_select: isMulti,
      isMultiSelect: isMulti,
    };
  })
  .refine((data) => data.question.length > 0, {
    message: "Question text cannot be empty.",
  });

export const askQuestionSchema = z
  .object({
    questions: z.union([
      z.array(questionItemSchema).min(1).max(10),
      questionItemSchema.transform((q) => [q]),
    ]).optional(),
    question: z.string().trim().min(1).max(5000).optional(),
    title: z.string().trim().min(1).max(5000).optional(),
    prompt: z.string().trim().min(1).max(5000).optional(),
    options: z.array(questionOptionItemSchema).max(20).optional(),
    is_multi_select: booleanOrString.optional(),
    isMultiSelect: booleanOrString.optional(),
    multiSelect: booleanOrString.optional(),
    multiple: booleanOrString.optional(),
  })
  .transform((data) => {
    const isMulti = Boolean(
      data.is_multi_select ?? data.isMultiSelect ?? data.multiSelect ?? data.multiple ?? false
    );
    const singleQ = (data.question || data.title || data.prompt || "").trim() || undefined;
    const singleOpts = data.options?.filter((o) => typeof o === "string" && o.trim().length > 0);
    // Return only canonical fields — drop stale aliases (title/prompt/
    // multiSelect/multiple) so downstream code never reads a stale copy.
    return {
      questions: data.questions,
      question: singleQ,
      options: singleOpts && singleOpts.length > 0 ? singleOpts : undefined,
      is_multi_select: isMulti,
      isMultiSelect: isMulti,
    };
  })
  .refine(
    (data) => (data.questions && data.questions.length > 0) || Boolean(data.question),
    { message: "Either 'questions' array or a 'question' string must be provided." },
  );
