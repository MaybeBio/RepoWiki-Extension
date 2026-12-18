export type AttachmentKind = 'currentFile' | 'selection' | 'files' | 'tree' | 'diff';
export interface AttachmentDescriptor { id: string; kind: AttachmentKind; label: string; detail?: string; }
export interface PendingAttachment extends AttachmentDescriptor { content: string; }
export class AttachmentError extends Error {}
