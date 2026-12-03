export interface PrivateCreation {
  readonly durability: "confirmed" | "unconfirmed";
  release(): void;
  rollback(): void;
}
