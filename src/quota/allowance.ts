/**
 * Whether an account may take in more bytes. An account is one person, named by the id of their
 * Better Auth user, and all their workspaces share one allowance.
 *
 * It answers for this moment and holds nothing: two questions at once can both hear yes. Whoever
 * takes bytes in reserves the space first (src/quota/storage.ts).
 */
export type UploadRefusal = 'storage_full' | 'no_plan';

export interface Allowance {
  canUpload(userId: string, bytes: number): Promise<{ ok: true } | { ok: false; reason: UploadRefusal }>;
}
