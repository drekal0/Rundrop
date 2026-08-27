import { Delivery, DeliveryStatus } from "./types";

/**
 * Persistence for delivery metadata + status mirror. There is deliberately no
 * method to store or read a preimage — the code never touches this store.
 * Swap InMemoryStore for a SQLite/Postgres impl behind the same interface.
 */
export interface DeliveryStore {
  create(d: Delivery): Promise<void>;
  get(id: string): Promise<Delivery | undefined>;
  setStatus(id: string, status: DeliveryStatus, at?: string): Promise<Delivery | undefined>;
  list(): Promise<Delivery[]>;
}

export class InMemoryStore implements DeliveryStore {
  private map = new Map<string, Delivery>();

  async create(d: Delivery): Promise<void> {
    if (this.map.has(d.id)) throw new Error("delivery exists");
    this.map.set(d.id, d);
  }

  async get(id: string): Promise<Delivery | undefined> {
    return this.map.get(id);
  }

  async setStatus(id: string, status: DeliveryStatus, at?: string): Promise<Delivery | undefined> {
    const d = this.map.get(id);
    if (!d) return undefined;
    d.status = status;
    if (status === "funded") d.fundedAt = at ?? new Date().toISOString();
    if (status === "released" || status === "refunded") d.settledAt = at ?? new Date().toISOString();
    this.map.set(id, d);
    return d;
  }

  async list(): Promise<Delivery[]> {
    return [...this.map.values()];
  }
}
