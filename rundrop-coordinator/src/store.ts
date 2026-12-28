import { Delivery } from "./types";

/**
 * Persistence for delivery metadata + status mirror. There is deliberately no
 * method to store or read a preimage — the code never touches this store.
 * InMemoryStore is for isolated tests only.
 */
export type Filter = {
  funder?: string;
  rider?: string;
  platform?: string;
  OR?: Array<{ funder: string } | { rider: string } | { platform: string }>;
};
export interface DeliveryStore {
  create(
    d: Delivery,
    dispatch?: import("./channels").Dispatch,
  ): Promise<void | boolean>;
  get(id: string): Promise<Delivery | undefined>;

  list(skip?: number, take?: number, filter?: Filter): Promise<Delivery[]>;
}

export class InMemoryStore implements DeliveryStore {
  private map = new Map<string, Delivery>();

  async create(d: Delivery): Promise<void | boolean> {
    if (this.map.has(d.id)) throw new Error("delivery exists");
    this.map.set(d.id, d);
  }

  async get(id: string): Promise<Delivery | undefined> {
    return this.map.get(id);
  }

  async list(skip = 0, take = 25, filter: Filter = {}): Promise<Delivery[]> {
    return [...this.map.values()]
      .filter((d) =>
        (filter.OR ?? [filter]).some((f) =>
          Object.entries(f).every(([k, v]) => d[k as keyof Delivery] === v),
        ),
      )
      .slice(skip, skip + take);
  }
}
