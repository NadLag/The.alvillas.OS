export class InventoryCatalogAccessError extends Error{}
export class InventoryCatalogConflictError extends Error{}
export class InventoryCatalogConfigurationUnavailableError extends Error{}
export class InventoryCatalogDefinitionError extends Error{}
export class InventoryCatalogStockHeldError extends Error{}
export class InventoryCatalogRateLimitError extends Error {
  constructor(readonly resetAt: Date) {
    super("Inventory export rate limit reached");
  }
}
