export type AttachmentKind = 'currentFile' | 'selection' | 'files' | 'tree' | 'diff';
export interface AttachmentDescriptor { id: string; kind: AttachmentKind; label: string; detail?: string; }
export interface CollectedAttachment {
  label: string;
  content: string;
  /** True when the file was truncated while reading (e.g. hit the read cap). */
  truncated?: boolean;
  /** Original character count before truncation, when known. */
  originalChars?: number;
}
export interface PendingAttachment extends AttachmentDescriptor {
  content: string;
  truncated?: boolean;
  originalChars?: number;
}
export class AttachmentError extends Error {}
