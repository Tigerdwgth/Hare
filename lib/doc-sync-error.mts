export class SyncError extends Error {
  code: string;
  params: Record<string, string | number>;
  constructor(code: string, params: Record<string, string | number> = {}) {
    super(code); this.code = code; this.params = params;
  }
}
