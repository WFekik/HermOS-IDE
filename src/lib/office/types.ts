/**
 * Shared metadata types for Real Office documents (.docx, .pptx, .xlsx, .xlsm, .csv, .tsv, .pdf).
 */

export type OfficeDocType = "presentation" | "document" | "spreadsheet" | "pdf";

export function inferOfficeDocType(filePath: string): OfficeDocType {
  const match = filePath.trim().toLowerCase().match(/\.[^./\\]+$/);
  const ext = match ? match[0] : "";
  if (ext === ".xlsx" || ext === ".xlsm" || ext === ".csv" || ext === ".tsv") {
    return "spreadsheet";
  }
  if (ext === ".pptx") {
    return "presentation";
  }
  if (ext === ".pdf") {
    return "pdf";
  }
  return "document";
}

export interface WorkspaceOfficeDocumentMeta {
  path: string;
  relPath: string;
  name: string;
  type: OfficeDocType;
  size: number;
  updatedAt: number;
}
