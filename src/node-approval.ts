import { randomUUID } from "node:crypto";
import fs from "node:fs";

export interface NodeChange { id: string; from: string; to: string }
export class NodeApproval {
  private last = "";
  private pending: NodeChange | null = null;
  private listeners = new Set<() => void>();
  constructor(private file?: string) {
    if (file && fs.existsSync(file)) {
      const state = JSON.parse(fs.readFileSync(file, "utf8"));
      this.last = state.last;
      this.pending = state.pending;
    }
  }
  get change() { return this.pending; }
  onPause(listener: () => void) { this.listeners.add(listener); }
  observe(leaf: string) {
    if (!leaf || leaf === "未知" || leaf === this.last) return;
    const from = this.last;
    this.last = leaf;
    if (from) {
      this.pending = { id: randomUUID(), from, to: leaf };
      for (const listener of this.listeners) listener();
    }
    this.save(this.pending);
  }
  confirm(id: string) {
    if (!this.pending || this.pending.id !== id) return false;
    this.save(null);
    this.pending = null;
    return true;
  }
  private save(pending: NodeChange | null) {
    if (!this.file) return;
    const tmp = this.file + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ last: this.last, pending }), {mode: 0o600});
    fs.renameSync(tmp, this.file);
  }
}
